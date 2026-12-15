import {
  Box,
  ChartColumn,
  FlaskConical,
  Heart,
  KeyRound,
  LayoutDashboard,
  LifeBuoy,
  ListOrdered,
  Settings,
  Wallet,
  type LucideIcon,
} from 'lucide-react'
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
    { to: LLM_PORTAL_PATH, label: 'Overview', icon: LayoutDashboard, end: true },
    { to: LLM_PATHS.models, label: 'LLM Catalog', icon: Box },
    { to: LLM_PATHS.wishlist, label: 'Wishlist', icon: Heart },
    { to: LLM_PATHS.playground, label: 'Playground', icon: FlaskConical },
    { to: LLM_PATHS.apiKeys, label: 'API Keys', icon: KeyRound },
    { to: LLM_PATHS.ordersHistory, label: 'Orders & History', icon: ListOrdered },
    { to: LLM_PATHS.usage, label: 'Usage & Analytics', icon: ChartColumn },
    { to: LLM_PATHS.billing, label: 'Billing', icon: Wallet },
  ],
  [
    { to: LLM_PATHS.settings, label: 'Settings & Account', icon: Settings },
    { to: LLM_PATHS.support, label: 'Support', icon: LifeBuoy },
  ],
]
