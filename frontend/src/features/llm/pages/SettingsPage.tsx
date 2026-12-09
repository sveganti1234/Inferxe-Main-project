import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import {
  ArrowLeft,
  Building2,
  Check,
  Eye,
  EyeOff,
  Lock,
  LogOut,
  ShieldCheck,
  UserRound,
  X,
} from 'lucide-react'
import { Button } from '../../../components/ui/Button'
import { LLM_PORTAL_PATH } from '../paths'
import {
  changeUserPassword,
  getSession,
  getUserPasswordLastUpdated,
  performSignOut,
  saveSession,
} from '../../../lib/authStore'
import { usePageMeta } from '../../../lib/hooks'
import { CustomerApiError } from '../../customer/data/http'
import { DISPLAY_NAME_MAX, updateDisplayName } from '../../customer/data/serviceClients'

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase()
  return (parts[0] ?? '').slice(0, 2).toUpperCase() || 'U'
}

type StrengthTone = 'none' | 'weak' | 'fair' | 'good' | 'strong'

/** Account settings for the LLM portal: profile, password, security status, and sign-out. */
export default function SettingsPage() {
  usePageMeta('Settings · LLM Portal', 'Your LLM portal account and security settings.')

  const session = getSession()
  const sessionUser = session?.user
  const savedName = sessionUser?.fullName || ''
  const profileEmail = sessionUser?.email || ''

  const [profileName, setProfileName] = useState(savedName)
  useEffect(() => setProfileName(savedName), [savedName])
  const profileAvatar = initialsOf(profileName || savedName || profileEmail)

  const [profileSaving, setProfileSaving] = useState(false)
  const [profileNotice, setProfileNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)

  const trimmedName = profileName.trim()
  const nameInvalid =
    trimmedName.length === 0
      ? 'Display name cannot be empty.'
      : trimmedName.length > DISPLAY_NAME_MAX
        ? `Use ${DISPLAY_NAME_MAX} characters or fewer.`
        : null
  const nameDirty = trimmedName !== savedName.trim()

  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showCurrent, setShowCurrent] = useState(false)
  const [showNew, setShowNew] = useState(false)
  const [showConfirm, setShowConfirm] = useState(false)
  const [pwdSubmitting, setPwdSubmitting] = useState(false)
  const [pwdError, setPwdError] = useState<string | null>(null)
  const [pwdSuccess, setPwdSuccess] = useState<string | null>(null)
  const [lastUpdated, setLastUpdated] = useState<string | null>(() => getUserPasswordLastUpdated(profileEmail))

  const pwdStrength = useMemo((): { tone: StrengthTone; label: string; percent: number } => {
    if (!newPassword) return { tone: 'none', label: 'Not entered', percent: 0 }
    let s = 0
    if (newPassword.length >= 8) s += 1
    if (newPassword.length >= 12) s += 1
    if (/[A-Z]/.test(newPassword) && /[a-z]/.test(newPassword)) s += 1
    if (/[0-9]/.test(newPassword)) s += 1
    if (/[^A-Za-z0-9]/.test(newPassword)) s += 1
    if (s <= 1) return { tone: 'weak', label: 'Weak', percent: 25 }
    if (s <= 2) return { tone: 'fair', label: 'Fair', percent: 50 }
    if (s <= 3) return { tone: 'good', label: 'Good', percent: 75 }
    return { tone: 'strong', label: 'Strong', percent: 100 }
  }, [newPassword])

  const rules = useMemo(
    () => ({
      minLen: newPassword.length >= 8,
      hasNumOrSymbol: /[0-9!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]/.test(newPassword),
      matches: Boolean(newPassword && confirmPassword && newPassword === confirmPassword),
    }),
    [newPassword, confirmPassword],
  )

  const formattedPwdDate = lastUpdated
    ? `Updated ${new Date(lastUpdated).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}`
    : 'Default credentials'

  const handleSaveProfile = async (e: FormEvent) => {
    e.preventDefault()
    if (nameInvalid || !nameDirty) return
    setProfileSaving(true)
    setProfileNotice(null)
    try {
      const saved = await updateDisplayName(trimmedName)
      const active = getSession()
      if (active?.user) {
        active.user.fullName = saved
        saveSession(active)
      }
      setProfileName(saved)
      setProfileNotice({ tone: 'success', text: 'Display name updated.' })
    } catch (err) {
      setProfileNotice({
        tone: 'error',
        text: err instanceof CustomerApiError ? err.message : 'Your display name could not be updated.',
      })
    } finally {
      setProfileSaving(false)
    }
  }

  const handlePasswordSubmit = async (e: FormEvent) => {
    e.preventDefault()
    setPwdError(null)
    setPwdSuccess(null)
    if (!currentPassword) {
      setPwdError('Please enter your current password.')
      return
    }
    if (newPassword.length < 8) {
      setPwdError('New password must be at least 8 characters long.')
      return
    }
    if (!rules.hasNumOrSymbol) {
      setPwdError('New password must include at least one number or special character.')
      return
    }
    if (newPassword !== confirmPassword) {
      setPwdError('New password and confirmation do not match.')
      return
    }
    if (currentPassword === newPassword) {
      setPwdError('New password must be different from your current password.')
      return
    }

    setPwdSubmitting(true)
    const res = await changeUserPassword(profileEmail, currentPassword, newPassword)
    setPwdSubmitting(false)
    if (!res.ok) {
      setPwdError(res.error || 'Password could not be updated.')
      return
    }
    setCurrentPassword('')
    setNewPassword('')
    setConfirmPassword('')
    setLastUpdated(getUserPasswordLastUpdated(profileEmail))
    setPwdSuccess('Password updated successfully.')
  }

  const passwordField = (
    id: string,
    label: string,
    value: string,
    setValue: (v: string) => void,
    show: boolean,
    setShow: (v: boolean) => void,
    placeholder: string,
    autoComplete: string,
  ) => (
    <div className="llm-field">
      <div className="llm-field__label-row">
        <label htmlFor={id}>{label}</label>
      </div>
      <div className="llm-field__password">
        <input
          id={id}
          type={show ? 'text' : 'password'}
          className="input"
          value={value}
          placeholder={placeholder}
          autoComplete={autoComplete}
          onChange={(e) => {
            setValue(e.target.value)
            setPwdError(null)
            setPwdSuccess(null)
          }}
        />
        <button
          type="button"
          className="llm-field__eye"
          aria-label={show ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`}
          onClick={() => setShow(!show)}
        >
          {show ? <EyeOff size={16} /> : <Eye size={16} />}
        </button>
      </div>
      <small className="llm-field__hint">{'\u00a0'}</small>
    </div>
  )

  return (
    <div className="llm-page llm-profile-page">
      <header className="llm-profile-header">
        <div className="llm-profile-header__main">
          <h1 className="llm-profile-header__title">User Profile &amp; Organization</h1>
          <p className="llm-profile-header__sub">Manage your personal account details, avatar, and role.</p>
        </div>
        <Link to={LLM_PORTAL_PATH} className="llm-backlink">
          <ArrowLeft size={15} aria-hidden /> Back to overview
        </Link>
      </header>

      <div className="llm-profile-toolbar">
        <div>
          <h2>Profile &amp; Security Settings</h2>
          <p>Manage identity credentials, change your account password, review security status, and inspect session tokens.</p>
        </div>
        <Button size="sm" variant="ghost" className="llm-jwt-btn" icon={<ShieldCheck size={16} aria-hidden />}>
          Inspect JWT Session Token
        </Button>
      </div>

      <section className="llm-panel llm-settings-card" aria-labelledby="llm-prof-title">
        <header className="llm-settings-card__head">
          <div>
            <h2 id="llm-prof-title" className="llm-settings-card__title">
              <UserRound size={17} aria-hidden /> Profile Credentials
            </h2>
            <p className="llm-settings-card__sub">How you appear across the Inferxe console</p>
          </div>
          <span className="llm-pill llm-pill--ok">Verified Tenant</span>
        </header>

        <form className="llm-settings-form" onSubmit={(e) => void handleSaveProfile(e)} noValidate>
          <div className="llm-profile-identity">
            <span className="llm-profile-identity__avatar" aria-hidden>
              {profileAvatar}
            </span>
            <span className="llm-profile-identity__text">
              <strong>{profileName || savedName || 'Account'}</strong>
              <small>{profileEmail || 'LLM Portal account'}</small>
            </span>
          </div>

          {profileNotice ? (
            <div
              className={`llm-alert llm-alert--${profileNotice.tone}`}
              role={profileNotice.tone === 'error' ? 'alert' : 'status'}
            >
              {profileNotice.tone === 'success' ? <Check size={15} aria-hidden /> : <X size={15} aria-hidden />}
              <span>{profileNotice.text}</span>
            </div>
          ) : null}

          <div className="llm-settings-grid llm-settings-grid--fields">
            <div className="llm-field">
              <div className="llm-field__label-row">
                <label htmlFor="llm-prof-fullname">Full Name</label>
              </div>
              <input
                id="llm-prof-fullname"
                type="text"
                required
                className="input"
                value={profileName}
                maxLength={DISPLAY_NAME_MAX}
                autoComplete="name"
                aria-invalid={nameDirty && Boolean(nameInvalid)}
                onChange={(e) => {
                  setProfileName(e.target.value)
                  setProfileNotice(null)
                }}
              />
              <small className={`llm-field__hint${nameDirty && nameInvalid ? ' llm-field__hint--bad' : ''}`}>
                {nameDirty && nameInvalid ? nameInvalid : '\u00a0'}
              </small>
            </div>

            <div className="llm-field">
              <div className="llm-field__label-row">
                <label htmlFor="llm-prof-email">Work Email</label>
                <span className="llm-sso-badge">Managed by SSO</span>
              </div>
              <input
                id="llm-prof-email"
                type="email"
                disabled
                className="input"
                value={profileEmail}
                title="Work email is managed by SSO"
              />
              <small className="llm-field__hint">
                Primary work email is governed by corporate SSO authentication. Contact administrator to modify.
              </small>
            </div>

            <div className="llm-field">
              <div className="llm-field__label-row">
                <label htmlFor="llm-prof-role">Access Role</label>
              </div>
              <input
                id="llm-prof-role"
                type="text"
                disabled
                className="input"
                value="Customer Tenant / Infrastructure Operator"
                title="Customer Tenant / Infrastructure Operator"
              />
              <small className="llm-field__hint">{'\u00a0'}</small>
            </div>
          </div>

          <div className="llm-settings-actions">
            <Button
              size="sm"
              className="llm-panel__cta"
              type="submit"
              disabled={profileSaving || !nameDirty || Boolean(nameInvalid)}
            >
              {profileSaving ? 'Saving…' : 'Save Profile Changes'}
            </Button>
          </div>
        </form>
      </section>

      <section className="llm-panel llm-settings-card" aria-labelledby="llm-pwd-title">
        <header className="llm-settings-card__head">
          <div>
            <h2 id="llm-pwd-title" className="llm-settings-card__title">
              <Lock size={17} aria-hidden /> Change Account Password
            </h2>
            <p className="llm-settings-card__sub">Security settings for your sign-in credentials</p>
          </div>
          <span className="llm-pill">{formattedPwdDate}</span>
        </header>

        <form className="llm-settings-form" onSubmit={(e) => void handlePasswordSubmit(e)}>
          {pwdError ? (
            <div className="llm-alert llm-alert--error" role="alert">
              <X size={15} aria-hidden />
              <span>{pwdError}</span>
            </div>
          ) : null}
          {pwdSuccess ? (
            <div className="llm-alert llm-alert--success" role="status">
              <Check size={15} aria-hidden />
              <span>{pwdSuccess}</span>
            </div>
          ) : null}

          <div className="llm-settings-grid llm-settings-grid--fields">
            {passwordField(
              'llm-pwd-current',
              'Current Password',
              currentPassword,
              setCurrentPassword,
              showCurrent,
              setShowCurrent,
              'Enter current password',
              'current-password',
            )}
            {passwordField(
              'llm-pwd-new',
              'New Password',
              newPassword,
              setNewPassword,
              showNew,
              setShowNew,
              'Enter new password (min. 8 characters)',
              'new-password',
            )}
            {passwordField(
              'llm-pwd-confirm',
              'Confirm New Password',
              confirmPassword,
              setConfirmPassword,
              showConfirm,
              setShowConfirm,
              'Re-enter new password',
              'new-password',
            )}
          </div>

          {newPassword ? (
            <div className="llm-pwd-meter" aria-hidden>
              <span className={`llm-pwd-meter__label is-${pwdStrength.tone}`}>Strength: {pwdStrength.label}</span>
              <div className="llm-pwd-meter__track">
                <div className={`llm-pwd-meter__fill is-${pwdStrength.tone}`} style={{ width: `${pwdStrength.percent}%` }} />
              </div>
            </div>
          ) : null}

          <ul className="llm-pwd-checks">
            <li className={rules.minLen ? 'is-ok' : undefined}>At least 8 characters long</li>
            <li className={rules.hasNumOrSymbol ? 'is-ok' : undefined}>Includes at least one number (0-9) or symbol</li>
            <li className={rules.matches ? 'is-ok' : undefined}>New password and confirmation match</li>
          </ul>

          <div className="llm-settings-actions">
            <Button size="sm" className="llm-panel__cta" type="submit" disabled={pwdSubmitting} icon={<Lock size={14} aria-hidden />}>
              {pwdSubmitting ? 'Updating…' : 'Update Password'}
            </Button>
          </div>
        </form>
      </section>

      <section className="llm-panel llm-settings-card" aria-labelledby="llm-sec-title">
        <header className="llm-settings-card__head">
          <div>
            <h2 id="llm-sec-title" className="llm-settings-card__title">
              <ShieldCheck size={17} aria-hidden /> Sovereign Tenant Security &amp; Enclave Status
            </h2>
            <p className="llm-settings-card__sub">Two-factor authentication, data residency and session security</p>
          </div>
          <span className="llm-pill">Local Enclave</span>
        </header>

        <div className="llm-enclave-grid">
          <div className="llm-enclave-item">
            <Check size={16} className="llm-enclave-item__check" aria-hidden />
            <span>Two-Factor Authentication (TOTP) Enabled</span>
            <span className="llm-pill llm-pill--ok">Active</span>
          </div>
          <div className="llm-enclave-item">
            <Check size={16} className="llm-enclave-item__check" aria-hidden />
            <span>Zero Cross-Border Data Transfer Enforced</span>
            <span className="llm-pill">MeitY SLA</span>
          </div>
          <div className="llm-enclave-item">
            <Check size={16} className="llm-enclave-item__check" aria-hidden />
            <span>OpenAI Drop-In SDK Gateway Paired</span>
            <span className="llm-pill llm-pill--ok">Active</span>
          </div>
        </div>

        <div className="llm-enclave-note">
          <ShieldCheck size={18} aria-hidden />
          <span>
            Demo profile credentials and authentication tokens are secured in local client storage. Production sessions
            verify Ed25519 signatures issued by Inferxe Sovereign Auth Enclaves.
          </span>
        </div>
      </section>

      <section className="llm-panel llm-settings-card" aria-labelledby="llm-org-title">
        <header className="llm-settings-card__head">
          <div>
            <h2 id="llm-org-title" className="llm-settings-card__title">
              <Building2 size={17} aria-hidden /> Organization &amp; Account
            </h2>
            <p className="llm-settings-card__sub">Workspace status and portal access</p>
          </div>
        </header>

        <dl className="llm-org-grid">
          <div>
            <dt>Portal</dt>
            <dd>LLM Portal</dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>
              <span className="llm-status-dot" aria-hidden /> Active
            </dd>
          </div>
          <div>
            <dt>Account</dt>
            <dd>{profileEmail || '—'}</dd>
          </div>
          <div>
            <dt>Display name</dt>
            <dd>{profileName || savedName || '—'}</dd>
          </div>
        </dl>

        <div className="llm-settings-actions">
          <Button
            size="sm"
            variant="ghost"
            className="llm-signout-btn"
            icon={<LogOut aria-hidden />}
            onClick={() => void performSignOut('/')}
          >
            Sign out
          </Button>
        </div>
      </section>
    </div>
  )
}
