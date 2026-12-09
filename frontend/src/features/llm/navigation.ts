import { Box, FlaskConical, KeyRound, Rocket, ScrollText, Settings, ShoppingBag, SlidersVertical, type LucideIcon } from 'lucide-react'
import { LLM_PATHS, LLM_PORTAL_PATH } from './paths'

export interface LlmNavItem {
  to: string
  label: string
  icon: LucideIcon
  /** Match the path exactly (the index page). */
  end?: boolean
}

/** The portal's pages, in sidebar groups (a divider between groups). Add a page here and in LlmPortalApp.tsx. */
export const LLM_NAV: LlmNavItem[][] = [
  [
    { to: LLM_PORTAL_PATH, label: 'Marketplace', icon: ShoppingBag, end: true },
    { to: LLM_PATHS.playground, label: 'Playground', icon: FlaskConical },
  ],
  [{ to: LLM_PATHS.fineTuning, label: 'Fine Tuning', icon: SlidersVertical }],
  [
    { to: LLM_PATHS.models, label: 'Models', icon: Box },
    { to: LLM_PATHS.deployments, label: 'Deployments', icon: Rocket },
    { to: LLM_PATHS.secrets, label: 'Secrets', icon: KeyRound },
  ],
  [
    { to: LLM_PATHS.settings, label: 'Settings & Account', icon: Settings },
    { to: LLM_PATHS.auditLogs, label: 'Audit Logs', icon: ScrollText },
  ],
]
