/**
 * Shared Serverless GPU workspace sub-navigation strip.
 * Keeps Overview, My Endpoints, Inferxe Hub, GPU Profiles, Jobs, and Usage & Billing
 * one click apart while staying synchronized with the sidebar's active NavLink state.
 */
import { NavLink } from 'react-router-dom'
import { getSection, sectionHref, type SectionId } from '../navigation'

const SERVERLESS_TABS: Array<{ id: SectionId; label: string }> = [
  { id: 'serverless-gpus', label: 'Overview' },
  { id: 'serverless-endpoints', label: 'My Endpoints' },
  { id: 'serverless-profiles', label: 'GPU Profiles' },
  { id: 'serverless-jobs', label: 'Jobs' },
  { id: 'serverless-usage', label: 'Usage & Billing' },
]

export function ServerlessSectionNav() {
  return (
    <nav className="cx-serverless-tabs" aria-label="Serverless GPU sections">
      {SERVERLESS_TABS.map(({ id, label }) => {
        const section = getSection(id)
        const Icon = section.icon
        return (
          <NavLink
            key={id}
            to={sectionHref(section)}
            end
            className={({ isActive }) => `cx-serverless-tab${isActive ? ' is-active' : ''}`}
          >
            <Icon size={15} aria-hidden="true" />
            <span>{label}</span>
          </NavLink>
        )
      })}
    </nav>
  )
}
