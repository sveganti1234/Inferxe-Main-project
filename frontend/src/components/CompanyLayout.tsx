import { useEffect, useRef, type ReactNode } from 'react'

export type CompanySectionId =
  | 'overview'
  | 'our-products'
  | 'about-inferxe'
  | 'how-it-works'
  | 'why-inferxe'
  | 'customer-stories'
  | 'support'
  | 'product-updates'
  | 'contact'

export const COMPANY_SECTIONS: { id: CompanySectionId; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'our-products', label: 'Our Products' },
  { id: 'about-inferxe', label: 'About Inferxe' },
  { id: 'how-it-works', label: 'How It Works' },
  { id: 'why-inferxe', label: 'Why Inferxe' },
  { id: 'customer-stories', label: 'Customer Stories' },
  { id: 'support', label: 'Support' },
  { id: 'product-updates', label: 'Product Updates' },
  { id: 'contact', label: 'Contact' },
]

export const COMPANY_NAV_ITEMS: { id: CompanySectionId; label: string; matchIds?: CompanySectionId[] }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'our-products', label: 'Products' },
  { id: 'how-it-works', label: 'How It Works' },
  { id: 'why-inferxe', label: 'Why Inferxe' },
  { id: 'customer-stories', label: 'Resources', matchIds: ['customer-stories', 'support', 'product-updates'] },
  { id: 'about-inferxe', label: 'About' },
  { id: 'contact', label: 'Contact' },
]

/**
 * Minimal sticky vertical navigation rail on desktop/tablet; collapses to a
 * horizontal scrollable selector on mobile. Active dot and label update
 * automatically via Scroll Spy.
 */
export function CompanySidebar({
  activeId,
  onSelect,
}: {
  activeId: CompanySectionId
  onSelect: (id: CompanySectionId) => void
}) {
  const navRef = useRef<HTMLElement>(null)

  useEffect(() => {
    const nav = navRef.current
    if (!nav || nav.scrollWidth <= nav.clientWidth) return
    const active = nav.querySelector<HTMLElement>('.company-sidebar__link.is-active')
    if (!active) return
    const targetLeft = active.offsetLeft - (nav.clientWidth - active.offsetWidth) / 2
    const clamped = Math.max(0, Math.min(targetLeft, nav.scrollWidth - nav.clientWidth))
    if (typeof nav.scrollTo === 'function') {
      nav.scrollTo({ left: clamped, behavior: 'smooth' })
    } else {
      nav.scrollLeft = clamped
    }
  }, [activeId])

  return (
    <aside className="company-sidebar" aria-label="Company navigation">
      <p className="company-sidebar__title">COMPANY</p>
      <nav ref={navRef} className="company-sidebar__nav" aria-label="Company sections">
        {COMPANY_NAV_ITEMS.map((item) => {
          const isActive = item.matchIds ? item.matchIds.includes(activeId) : item.id === activeId
          return (
            <a
              key={item.id}
              href={`#${item.id}`}
              aria-current={isActive ? 'location' : undefined}
              className={`company-sidebar__link ${isActive ? 'is-active' : ''}`}
              onClick={(e) => {
                e.preventDefault()
                onSelect(item.id)
              }}
            >
              <span className="company-sidebar__dot" aria-hidden="true" />
              <span>{item.label}</span>
            </a>
          )
        })}
      </nav>
    </aside>
  )
}

/** Two-column Company layout: sticky vertical sidebar on the left, continuous sections on the right. */
export function CompanyLayout({
  activeId,
  onSelect,
  children,
}: {
  activeId: CompanySectionId
  onSelect: (id: CompanySectionId) => void
  children: ReactNode
}) {
  return (
    <div className="container company-shell">
      <CompanySidebar activeId={activeId} onSelect={onSelect} />
      <div className="company-shell__main">{children}</div>
    </div>
  )
}
