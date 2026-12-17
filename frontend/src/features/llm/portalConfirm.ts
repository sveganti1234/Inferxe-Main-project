/**
 * The LLM portal shares the account with the GPU portal, so a signed-in user is not asked for a password again; instead
 * each browser tab confirms once which account enters the LLM portal. Signing in on the LLM portal's own sign-in page
 * counts as confirming. sessionStorage: a new tab or a new browser session asks again.
 */
const KEY = 'inferxe_llm_portal_confirmed_user'

export function isLlmPortalConfirmed(userId: string): boolean {
  try {
    return sessionStorage.getItem(KEY) === userId
  } catch {
    return true // storage blocked: do not trap the user on the confirm screen
  }
}

export function confirmLlmPortal(userId: string): void {
  try {
    sessionStorage.setItem(KEY, userId)
  } catch {
    // storage blocked: isLlmPortalConfirmed lets the user through anyway
  }
}
