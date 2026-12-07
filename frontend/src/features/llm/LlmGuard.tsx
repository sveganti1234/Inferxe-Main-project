import { useEffect, useState, type ReactNode } from 'react'
import { Navigate } from 'react-router-dom'
import * as authStore from '../../lib/authStore'
import { LLM_PORTAL_LOGIN_PATH } from './paths'

/**
 * Keeps the LLM portal for signed-in users. A visitor without a valid session is sent to sign-in and returned to
 * the portal afterwards. The server checks the same session on every chat request, so this guard is a convenience,
 * not the security boundary.
 */
export function LlmGuard({ children }: { children: ReactNode }) {
  const [state, setState] = useState<'checking' | 'authorized' | 'to_login'>('checking')

  useEffect(() => {
    let active = true

    const evaluate = async () => {
      // An explicit sign-out already redirects to /login once it finishes; do not race it with a second redirect.
      if (authStore.isSigningOutRedirect?.()) {
        if (active) setState('checking')
        return
      }
      const session = await authStore.ensureFreshSession()
      if (!active) return
      if (authStore.isSigningOutRedirect?.()) {
        setState('checking')
        return
      }
      setState(session?.token ? 'authorized' : 'to_login')
    }

    void evaluate()
    // Re-check when the session changes elsewhere (sign-out, refresh failure, another tab, back/forward cache).
    const onChange = () => void evaluate()
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) void evaluate()
    }
    window.addEventListener('inferxe_auth_change', onChange)
    window.addEventListener('storage', onChange)
    window.addEventListener('pageshow', onPageShow)
    return () => {
      active = false
      window.removeEventListener('inferxe_auth_change', onChange)
      window.removeEventListener('storage', onChange)
      window.removeEventListener('pageshow', onPageShow)
    }
  }, [])

  if (state === 'checking') {
    return (
      <div className="page-loading" aria-label="Verifying credentials">
        <span className="page-loading__spinner" />
      </div>
    )
  }
  if (state === 'to_login') return <Navigate to={LLM_PORTAL_LOGIN_PATH} replace />
  return <>{children}</>
}
