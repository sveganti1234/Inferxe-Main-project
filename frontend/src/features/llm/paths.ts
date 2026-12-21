/**
 * Where the LLM portal lives. Dependency-free on purpose, so the home page, login and App can import it
 * without pulling the portal into their bundles.
 */
export const LLM_PORTAL_PATH = '/llm'
/** The portal index (/llm) is the overview; the other pages live under it. */
export const LLM_PATHS = {
  models: `${LLM_PORTAL_PATH}/models`,
  wishlist: `${LLM_PORTAL_PATH}/wishlist`,
  playground: `${LLM_PORTAL_PATH}/playground`,
  apiKeys: `${LLM_PORTAL_PATH}/api-keys`,
  ordersHistory: `${LLM_PORTAL_PATH}/orders-history`,
  usage: `${LLM_PORTAL_PATH}/usage`,
  billing: `${LLM_PORTAL_PATH}/billing`,
  notifications: `${LLM_PORTAL_PATH}/notifications`,
  settings: `${LLM_PORTAL_PATH}/settings`,
  support: `${LLM_PORTAL_PATH}/support`,
} as const

/** The sign-in screen that returns the visitor to the LLM portal afterwards. */
export const LLM_PORTAL_LOGIN_PATH = `/login?next=${encodeURIComponent(LLM_PORTAL_PATH)}`

export function isLlmPortalPath(pathname: string): boolean {
  return pathname === LLM_PORTAL_PATH || pathname.startsWith(`${LLM_PORTAL_PATH}/`)
}
