import { MessageSquare, type LucideIcon } from 'lucide-react'
import { LLM_PORTAL_PATH } from './paths'

export interface LlmNavItem {
  to: string
  label: string
  icon: LucideIcon
  /** Match the path exactly (the index page). */
  end?: boolean
}

/** The portal's pages. Add a page here and in LlmPortalApp.tsx. */
export const LLM_NAV: LlmNavItem[] = [{ to: LLM_PORTAL_PATH, label: 'Chat', icon: MessageSquare, end: true }]
