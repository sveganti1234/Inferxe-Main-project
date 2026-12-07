import { LogOut } from 'lucide-react'
import { Button } from '../../../components/ui/Button'
import { getSession, performSignOut } from '../../../lib/authStore'
import { usePageMeta } from '../../../lib/hooks'

/** The signed-in account. The customer console owns the profile; this page only shows it. */
export default function SettingsPage() {
  usePageMeta('Settings · LLM Portal', 'Your LLM portal account.')
  const user = getSession()?.user

  return (
    <>
      <header className="llm-head">
        <h1 className="llm-head__title">Settings</h1>
        <p className="llm-head__sub">Your LLM portal account. It uses the same sign-in as the Inferxe customer console.</p>
      </header>
      <div className="glass llm-settings">
        <dl>
          <dt>Name</dt>
          <dd>{user?.fullName || '—'}</dd>
          <dt>Email</dt>
          <dd>{user?.email || '—'}</dd>
        </dl>
        <Button variant="glass" size="sm" icon={<LogOut aria-hidden />} onClick={() => void performSignOut('/login')}>
          Sign out
        </Button>
      </div>
    </>
  )
}
