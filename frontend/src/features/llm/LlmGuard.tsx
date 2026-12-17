import { useEffect, useState, type ReactNode } from 'react'
import { Navigate } from 'react-router-dom'
import { ArrowRight, UserRound } from 'lucide-react'
import { LogoMark } from '../../components/Logo'
import './styles/portalConfirm.css'
import { confirmLlmPortal, isLlmPortalConfirmed } from './portalConfirm'
import * as authStore from '../../lib/authStore'
import { LLM_PORTAL_LOGIN_PATH } from './paths'

/**
 * Keeps the LLM portal for signed-in users. A visitor without a valid session is sent to sign-in and returned to
 * the portal afterwards. The server checks the same session on every chat request, so this guard is a convenience,
 * not the security boundary.
 */
export function LlmGuard({ children }: { children: ReactNode }) {
  const [state, setState] = useState<'checking' | 'authorized' | 'to_login'>('checking')
  const [session, setSession] = useState<authStore.AuthSession | null>(null)
  const [, setConfirmed] = useState(0) // re-render after Continue

  useEffect(() => {
    let active = true

    const evaluate = async () => {
      // An explicit sign-out already redirects to / once it finishes; do not race it with a second redirect.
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
      setSession(session)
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
  if (session && !isLlmPortalConfirmed(session.user.id)) {
    return (
      <PortalConfirm
        name={session.user.fullName || session.user.email}
        email={session.user.email}
        onContinue={() => {
          confirmLlmPortal(session.user.id)
          setConfirmed((n) => n + 1)
        }}
        onSwitch={() => void authStore.performSignOut(LLM_PORTAL_LOGIN_PATH)}
      />
    )
  }
  return <>{children}</>
}

/** "Continue to the LLM portal as …": the account is already signed in, so one click enters, or switch accounts. */
function PortalConfirm({ name, email, onContinue, onSwitch }: { name: string; email: string; onContinue: () => void; onSwitch: () => void }) {
  return (
    <main className="llm-confirm">
      <section className="llm-confirm__card" aria-labelledby="llm-confirm-title">
        <LogoMark size={44} />
        <h1 id="llm-confirm-title" className="llm-confirm__title">Continue to the LLM portal</h1>
        <p className="llm-confirm__sub">You are signed in to Inferxe. Use this account for models, the Playground and the API?</p>
        <div className="llm-confirm__account">
          <span className="llm-confirm__avatar" aria-hidden="true">
            <UserRound size={20} />
          </span>
          <span className="llm-confirm__who">
            <strong>{name}</strong>
            {email && email !== name ? <small>{email}</small> : null}
          </span>
        </div>
        <button type="button" className="llm-confirm__primary" onClick={onContinue} autoFocus>
          Continue as {name.split(/\s+/)[0]} <ArrowRight size={16} aria-hidden="true" />
        </button>
        <button type="button" className="llm-confirm__secondary" onClick={onSwitch}>
          Use another account
        </button>
      </section>
    </main>
  )
}
