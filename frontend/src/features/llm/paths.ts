/**
 * Where the LLM portal lives. Dependency-free on purpose, so the home page, login and App can import it
 * without pulling the portal into their bundles.
 */
export const LLM_PORTAL_PATH = '/llm'
/** The portal index (/llm) is the model marketplace; the other pages live under it. */
export const LLM_PATHS = {
  playground: `${LLM_PORTAL_PATH}/playground`,
  fineTuning: `${LLM_PORTAL_PATH}/fine-tuning`,
  models: `${LLM_PORTAL_PATH}/models`,
  deployments: `${LLM_PORTAL_PATH}/deployments`,
  secrets: `${LLM_PORTAL_PATH}/secrets`,
  settings: `${LLM_PORTAL_PATH}/settings`,
  auditLogs: `${LLM_PORTAL_PATH}/audit-logs`,
} as const

/** The sign-in screen that returns the visitor to the LLM portal afterwards. */
export const LLM_PORTAL_LOGIN_PATH = `/login?next=${encodeURIComponent(LLM_PORTAL_PATH)}`

export function isLlmPortalPath(pathname: string): boolean {
  return pathname === LLM_PORTAL_PATH || pathname.startsWith(`${LLM_PORTAL_PATH}/`)
}
