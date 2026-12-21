import { useCallback, useEffect, useState, type RefObject } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { Link, NavLink, useLocation } from 'react-router-dom'
import { ChevronDown, ExternalLink, PanelLeftClose, PanelLeftOpen, X } from 'lucide-react'
import { LogoMark } from '../../../components/Logo'
import { CONSOLE_SECTIONS, NAV_GROUPS, NAV_SUBMENUS, getSection, sectionForPath, sectionHref, type ConsoleSection, type NavSubmenuId } from '../navigation'
import { SidebarWalletCard } from '../ui/SidebarWalletCard'
import type { ConsoleSignals } from './useConsoleSignals'

const ACTIVE_SPRING = { type: 'spring', stiffness: 420, damping: 36, mass: 0.9 } as const
const HOVER_SPRING = { type: 'spring', stiffness: 500, damping: 40, opacity: { duration: 0.12 } } as const

type NavGroup = ConsoleSection['group']

/** Collapsed navigation groups are remembered per browser (a convenience only — never required). */
export const NAV_GROUPS_STORAGE_KEY = 'inferxe_cx_nav_collapsed_groups_v1'
export const NAV_SUBMENUS_STORAGE_KEY = 'inferxe_cx_nav_collapsed_submenus_v1'

function readCollapsedGroups(): Set<NavGroup> {
  try {
    const raw = localStorage.getItem(NAV_GROUPS_STORAGE_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(parsed) ? (parsed.filter((g) => NAV_GROUPS.includes(g as NavGroup)) as NavGroup[]) : [])
  } catch {
    return new Set()
  }
}

function writeCollapsedGroups(groups: Set<NavGroup>): void {
  try {
    localStorage.setItem(NAV_GROUPS_STORAGE_KEY, JSON.stringify([...groups]))
  } catch {
    /* storage unavailable: the state simply isn't remembered */
  }
}

function readCollapsedSubmenus(): Set<NavSubmenuId> {
  try {
    const raw = localStorage.getItem(NAV_SUBMENUS_STORAGE_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(parsed) ? (parsed.filter((id) => id in NAV_SUBMENUS) as NavSubmenuId[]) : [])
  } catch {
    return new Set()
  }
}

function writeCollapsedSubmenus(submenus: Set<NavSubmenuId>): void {
  try {
    localStorage.setItem(NAV_SUBMENUS_STORAGE_KEY, JSON.stringify([...submenus]))
  } catch {
    /* storage unavailable: the state simply isn't remembered */
  }
}

/** Collapsible-group state: toggled by the user, and the group of the current route always reopens. */
function useCollapsedGroups(activeGroup: NavGroup | null) {
  const [collapsed, setCollapsed] = useState<Set<NavGroup>>(readCollapsedGroups)

  useEffect(() => {
    if (!activeGroup) return
    setCollapsed((prev) => {
      if (!prev.has(activeGroup)) return prev
      const next = new Set(prev)
      next.delete(activeGroup)
      writeCollapsedGroups(next)
      return next
    })
  }, [activeGroup])

  const toggle = useCallback((group: NavGroup) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(group)) next.delete(group)
      else next.add(group)
      writeCollapsedGroups(next)
      return next
    })
  }, [])

  return { collapsed, toggle }
}

/** Expandable submenu state (e.g. GPU Marketplace): auto-opens when one of its children is active. */
function useCollapsedSubmenus(activeSubmenu: NavSubmenuId | null) {
  const [collapsed, setCollapsed] = useState<Set<NavSubmenuId>>(readCollapsedSubmenus)

  useEffect(() => {
    if (!activeSubmenu) return
    setCollapsed((prev) => {
      if (!prev.has(activeSubmenu)) return prev
      const next = new Set(prev)
      next.delete(activeSubmenu)
      writeCollapsedSubmenus(next)
      return next
    })
  }, [activeSubmenu])

  const toggle = useCallback((id: NavSubmenuId) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      writeCollapsedSubmenus(next)
      return next
    })
  }, [])

  return { collapsed, toggle }
}

type NavEntry =
  | { kind: 'item'; section: ConsoleSection }
  | { kind: 'submenu'; id: NavSubmenuId; items: ConsoleSection[] }

function groupNavEntries(sections: ConsoleSection[]): NavEntry[] {
  const entries: NavEntry[] = []
  for (const section of sections) {
    if (!section.parentId) {
      entries.push({ kind: 'item', section })
      continue
    }
    const prev = entries[entries.length - 1]
    if (prev && prev.kind === 'submenu' && prev.id === section.parentId) {
      prev.items.push(section)
    } else {
      entries.push({ kind: 'submenu', id: section.parentId, items: [section] })
    }
  }
  return entries
}

const groupDomId = (group: NavGroup) => `cx-nav-group-${group.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`

export function CustomerSidebar({
  account,
  signals,
  rail,
  onToggleRail,
  open,
  mobile,
  onClose,
  onNavigate,
  closeButtonRef,
}: {
  account: { name: string; email: string | null; initials: string } | null
  signals: ConsoleSignals
  rail: boolean
  onToggleRail: () => void
  open: boolean
  /** True in the ≤1023px layout, where the sidebar is an off-canvas drawer. */
  mobile: boolean
  onClose: () => void
  onNavigate: () => void
  closeButtonRef: RefObject<HTMLButtonElement | null>
}) {
  const [hovered, setHovered] = useState<string | null>(null)
  const { pathname } = useLocation()
  const currentSection = sectionForPath(pathname)
  const activeGroup = currentSection?.group ?? null
  const activeSubmenu = currentSection?.parentId ?? null
  const { collapsed, toggle } = useCollapsedGroups(activeGroup)
  const { collapsed: collapsedSubmenus, toggle: toggleSubmenu } = useCollapsedSubmenus(activeSubmenu)
  // Collapsed (icon-only) sidebar: names appear beside each icon through the console's HoverTip.
  const showRail = rail && !mobile
  const railTip = (text: string) => (showRail ? { 'data-tip': text, 'data-tip-side': 'right' } : {})
  // Off-canvas and closed: remove from the tab order and the accessibility tree.
  const hidden = mobile && !open
  const inference =
    signals.inferenceAvailable === true && signals.inferenceSimulated
      ? { dot: 'cx-dot--warn', text: 'Inference API in demo mode' }
      : signals.inferenceAvailable === true
      ? { dot: 'cx-dot--live is-pulsing', text: 'Inference API online' }
      : signals.inferenceAvailable === false
        ? { dot: 'cx-dot--warn', text: 'Inference API unavailable' }
        : signals.inferenceChecked
          ? { dot: '', text: 'Inference status unknown' }
          : { dot: '', text: 'Checking inference API…' }

  return (
    <aside
      id="cx-sidebar"
      className={`cx-sidebar${open ? ' is-open' : ''}`}
      aria-label="Console navigation"
      inert={hidden || undefined}
      role={mobile && open ? 'dialog' : undefined}
      aria-modal={mobile && open ? true : undefined}
    >
      <div className="cx-brand">
        <LogoMark size={30} />
        <span className="cx-brand__name">
          Infer<em>xe</em>
        </span>
        <button
          type="button"
          className="cx-collapse"
          onClick={onToggleRail}
          aria-pressed={rail}
          aria-label={rail ? 'Expand sidebar' : 'Collapse sidebar'}
          title={showRail ? undefined : 'Collapse sidebar'}
          {...railTip('Expand sidebar')}
        >
          {rail ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
          <span className="cx-collapse__text">Collapse sidebar</span>
        </button>
        <button ref={closeButtonRef} type="button" className="cx-iconbtn cx-drawer-close" onClick={onClose} aria-label="Close navigation">
          <X size={18} />
        </button>
      </div>

      {!showRail && <SidebarWalletCard onNavigate={onNavigate} />}

      <nav className="cx-nav" onMouseLeave={() => setHovered(null)}>
        {NAV_GROUPS.map((group) => {
          const sections = CONSOLE_SECTIONS.filter((s) => s.group === group && !s.hideInNav)
          if (sections.length === 0) return null
          // Single-item groups (General) are not collapsible; the icon rail always shows every item.
          const collapsible = sections.length > 1 && !showRail
          const isOpen = !collapsible || !collapsed.has(group)
          const listId = groupDomId(group)
          return (
          <div className={`cx-nav__group${isOpen ? '' : ' is-collapsed'}`} key={group}>
            {collapsible ? (
              <button
                type="button"
                className="cx-nav__label cx-nav__toggle"
                aria-expanded={isOpen}
                aria-controls={listId}
                onClick={() => toggle(group)}
              >
                <span className="cx-nav__label-text">{group}</span>
                <ChevronDown size={13} className="cx-nav__chevron" aria-hidden="true" />
              </button>
            ) : (
              <div className="cx-nav__label">{group}</div>
            )}
            <div className="cx-nav__items" id={listId} hidden={!isOpen}>
            {isOpen && groupNavEntries(sections).map((entry) => {
              const renderLeafLink = (section: ConsoleSection, submenuChild = false) => {
                const Icon = section.icon
                return (
                  <NavLink
                    key={section.id}
                    to={sectionHref(section)}
                    // Dedicated GPU matches /gpus exactly; Serverless GPU stays highlighted across all internal tab URLs (/gpus/serverless/*).
                    end={section.path === '' || section.id === 'gpus'}
                    className={`cx-nav__item${submenuChild ? ' cx-nav__subitem' : ''}`}
                    aria-label={showRail ? section.label : undefined}
                    {...railTip(section.label)}
                    onClick={onNavigate}
                    onMouseEnter={() => setHovered(section.id)}
                  >
                    {({ isActive }) => (
                      <>
                        {/* One shared pill per kind: it slides between items instead of jumping. */}
                        {isActive ? <motion.span layoutId="cx-nav-active" className="cx-nav__pill" transition={ACTIVE_SPRING} aria-hidden="true" /> : null}
                        <AnimatePresence>
                        {hovered === section.id && !isActive ? (
                          <motion.span
                            layoutId="cx-nav-hover"
                            className="cx-nav__hoverpill"
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            transition={HOVER_SPRING}
                            aria-hidden="true"
                          />
                        ) : null}
                        </AnimatePresence>
                        <Icon size={submenuChild ? 16 : 18} strokeWidth={1.9} aria-hidden="true" />
                        <span className="cx-nav__text">{section.label}</span>
                      </>
                    )}
                  </NavLink>
                )
              }

              if (entry.kind === 'item') {
                return renderLeafLink(entry.section, false)
              }

              // In compact icon-rail mode, expose child icons directly so Dedicated GPU and Serverless GPU stay 1-click reachable.
              if (showRail) {
                return entry.items.map((section) => renderLeafLink(section, false))
              }

              const meta = NAV_SUBMENUS[entry.id]
              const ParentIcon = meta.icon
              const hasActiveChild = entry.items.some((item) => currentSection?.id === item.id) || Boolean(currentSection && currentSection.parentId === entry.id)
              const subOpen = !collapsedSubmenus.has(entry.id)
              const subListId = `cx-nav-submenu-${entry.id}`

              return (
                <div className={`cx-nav__parent${subOpen ? '' : ' is-collapsed'}`} key={entry.id}>
                  <button
                    type="button"
                    className={`cx-nav__subtoggle${hasActiveChild ? ' is-active-parent' : ''}`}
                    aria-expanded={subOpen}
                    aria-controls={subListId}
                    onClick={() => toggleSubmenu(entry.id)}
                  >
                    <ParentIcon size={18} strokeWidth={1.9} aria-hidden="true" />
                    <span className="cx-nav__text">{meta.label}</span>
                    <ChevronDown size={14} className="cx-nav__chevron" aria-hidden="true" />
                  </button>
                  <div className="cx-nav__sublist" id={subListId} hidden={!subOpen}>
                    {subOpen ? entry.items.map((section) => renderLeafLink(section, true)) : null}
                  </div>
                </div>
              )
            })}
            </div>
          </div>
          )
        })}
      </nav>

      <div className="cx-sidebar__footer">
        <div className="cx-service" role="status" title={showRail ? undefined : inference.text} {...railTip(inference.text)}>
          <span className={`cx-dot ${inference.dot}`} aria-hidden="true" />
          <span className="cx-service__text">{inference.text}</span>
        </div>
        <div className="cx-sidefoot">
          {account ? (
            <Link to={sectionHref(getSection('settings'))} className="cx-sideaccount" title={showRail ? undefined : 'Account settings'} {...railTip('Account settings')} onClick={onNavigate}>
              <span className="cx-avatar" aria-hidden="true">{account.initials}</span>
              <span className="cx-sideaccount__text">
                <strong>{account.name}</strong>
                {account.email ? <small>{account.email}</small> : null}
              </span>
            </Link>
          ) : <span className="cx-sidefoot__spacer" />}
        </div>
        <Link to="/" className="cx-backlink" title={showRail ? undefined : 'Back to Public Website'} {...railTip('Back to Public Website')}>
          <ExternalLink size={15} aria-hidden="true" />
          <span className="cx-backlink__text">Back to Public Website</span>
        </Link>
      </div>
    </aside>
  )
}
