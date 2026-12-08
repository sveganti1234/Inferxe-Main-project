import type { LucideIcon } from 'lucide-react'
import { usePageMeta } from '../../../lib/hooks'
import { LinkButton } from '../../../components/ui/Button'
import { LLM_PATHS } from '../paths'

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
    <>
      <header className="llm-head">
        <h1 className="llm-head__title">{title}</h1>
        <p className="llm-head__sub">{sub}</p>
      </header>
      <div className="glass llm-empty">
        <Icon aria-hidden />
        <strong>{empty}</strong>
        <p className="dim">This part of the LLM portal is coming soon. Meanwhile, browse the models and try them in the Playground.</p>
        <LinkButton to={LLM_PATHS.models} size="sm" variant="glass">
          Browse models
        </LinkButton>
      </div>
    </>
  )
}
