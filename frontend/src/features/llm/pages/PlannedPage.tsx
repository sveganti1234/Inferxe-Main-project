import type { LucideIcon } from 'lucide-react'
import { ArrowLeft } from 'lucide-react'
import { Link } from 'react-router-dom'
import { usePageMeta } from '../../../lib/hooks'
import { LinkButton } from '../../../components/ui/Button'
import { LLM_PATHS, LLM_PORTAL_PATH } from '../paths'

interface Props {
  title: string
  sub: string
  icon: LucideIcon
  /** What the empty list says. */
  empty: string
}

/**
 * A portal page whose service is not built yet: an honest empty state, never sample rows.
 * shortcut: no backend behind Overview, Routing, API Keys, Usage, Billing, Documentation or Support yet; give each its own page once its API exists.
 */
export default function PlannedPage({ title, sub, icon: Icon, empty }: Props) {
  usePageMeta(`${title} · LLM Portal`, sub)
  return (
    <div className="llm-page">
      <header className="llm-page-header">
        <div className="llm-page-header__main">
          <h1 className="llm-page-header__title">{title}</h1>
          <p className="llm-page-header__sub">{sub}</p>
        </div>
        <Link to={LLM_PORTAL_PATH} className="llm-backlink">
          <ArrowLeft size={15} aria-hidden /> Back to overview
        </Link>
      </header>

      <section className="llm-panel llm-page-card" aria-labelledby="llm-planned-title">
        <header className="llm-page-card__head">
          <div>
            <h2 id="llm-planned-title" className="llm-page-card__title">
              <Icon size={17} aria-hidden /> {title}
            </h2>
            <p className="llm-page-card__sub">{sub}</p>
          </div>
          <span className="llm-pill">Coming soon</span>
        </header>

        <div className="llm-empty llm-empty--inline">
          <Icon aria-hidden />
          <strong>{empty}</strong>
          <p className="dim">
            This part of the LLM portal is coming soon. Meanwhile, browse the models and try them in the Playground.
          </p>
          <LinkButton to={LLM_PATHS.models} size="sm" arrow className="llm-panel__cta">
            Browse models
          </LinkButton>
        </div>
      </section>
    </div>
  )
}
