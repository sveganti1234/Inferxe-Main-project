/**
 * Profile & Settings — personal identity (name, email, avatar, access role), account password,
 * security status and JWT session inspection.
 *
 * Workspace-level settings (spending limit, CORS origins, notifications, organization details and limits)
 * live on the Workspace Settings page; this page deliberately does not repeat them.
 */
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { ArrowLeft, Check, Copy, Eye, EyeOff, Lock, ShieldCheck, UserRound, X } from 'lucide-react'
import { usePageMeta } from '../../../lib/hooks'
import { changeUserPassword, getSession, getUserPasswordLastUpdated, saveSession } from '../../../lib/authStore'
import { CustomerApiError } from '../data/http'
import { DISPLAY_NAME_MAX, updateDisplayName } from '../data/serviceClients'
import { selectProfileSummary } from '../data/selectors'
import { useCustomerWorkspace } from '../data/WorkspaceContext'
import { getSection } from '../navigation'
import { Dialog } from '../ui/Dialog'
import { Button, ButtonLink, Card, CardHeader, StatusPill } from '../ui/primitives'

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase()
  return (parts[0] ?? '').slice(0, 2).toUpperCase() || 'PS'
}

type StrengthTone = 'none' | 'weak' | 'fair' | 'good' | 'strong'

export default function ProfilePage({ embedded = false }: { embedded?: boolean } = {}) {
  const section = getSection('profile')
  usePageMeta(
    embedded ? 'Settings · Inferxe' : 'User Profile & Organization · Inferxe',
    embedded ? getSection('settings').description : section.description,
  )
  const { workspace, refresh } = useCustomerWorkspace()

  const session = getSession()
  const sessionUser = session?.user

  // ── Identity ──
  const savedName = workspace?.profile?.full_name || sessionUser?.fullName || ''  // no invented personal name
  const profileEmail = workspace?.profile?.email || sessionUser?.email || ''  // no invented personal email
  // Organization is shown for context only; it is managed on the Workspace Settings page.
  const orgName =
    (workspace ? selectProfileSummary(workspace).organization?.name : null) ||
    (sessionUser as { organization?: string } | undefined)?.organization ||
    'Customer Workspace'

  const [profileName, setProfileName] = useState(savedName)
  useEffect(() => setProfileName(savedName), [savedName])
  const profileAvatar = initialsOf(profileName || savedName)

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

  // ── Password ──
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

  // ── JWT inspector ──
  const [showJwtModal, setShowJwtModal] = useState(false)
  const [copiedToken, setCopiedToken] = useState(false)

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

  const rules = useMemo(() => ({
    minLen: newPassword.length >= 8,
    hasNumOrSymbol: /[0-9!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]/.test(newPassword),
    matches: Boolean(newPassword && confirmPassword && newPassword === confirmPassword),
  }), [newPassword, confirmPassword])

  const handleSaveProfile = async (e: FormEvent) => {
    e.preventDefault()
    if (nameInvalid || !nameDirty) return
    setProfileSaving(true)
    setProfileNotice(null)
    try {
      await updateDisplayName(trimmedName)
      // Keep the signed-in session (sidebar account name) in step with the saved profile.
      const activeSession = getSession()
      if (activeSession?.user) {
        activeSession.user.fullName = trimmedName
        saveSession(activeSession)
      }
      setProfileNotice({ tone: 'success', text: 'Display name updated.' })
      refresh?.()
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

    if (res.ok) {
      setPwdSuccess('Account password has been successfully updated.')
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
      const now = new Date().toISOString()
      setLastUpdated(now)
      try {
        localStorage.setItem(`inferxe_pwd_updated_${profileEmail.trim().toLowerCase()}`, now)
      } catch {}
    } else {
      setPwdError(res.error || 'Failed to update password. Please check your credentials.')
    }
  }

  const handleResetPassword = () => {
    setCurrentPassword('')
    setNewPassword('')
    setConfirmPassword('')
    setPwdError(null)
    setPwdSuccess(null)
  }

  const formattedDate = useMemo(() => {
    if (!lastUpdated) return 'Default Credentials'
    try {
      const d = new Date(lastUpdated)
      return `Updated ${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`
    } catch {
      return 'Recently Updated'
    }
  }, [lastUpdated])

  const hasPasswordInput = Boolean(currentPassword || newPassword || confirmPassword)

  const handleCopyBearer = () => {
    const mockBearer = 'eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c3JfOTRhN2UyYjEwOWM0IiwiZW1haWwiOiJ2ZWdhbnRpc2FoaXRoQGdtYWlsLmNvbSJ9.simulated_eddsa_signature'
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(mockBearer).then(() => {
        setCopiedToken(true)
        setTimeout(() => setCopiedToken(false), 2500)
      })
    }
  }

  const passwordField = (
    id: string,
    label: string,
    value: string,
    setValue: (v: string) => void,
    shown: boolean,
    setShown: (v: boolean) => void,
    placeholder: string,
    autoComplete: string,
    toggleLabel: string,
    extra?: ReactNode,
    after?: ReactNode,
  ) => (
    <div className="cx-field">
      <div className="cx-field-label-row">
        <label htmlFor={id}>{label}</label>
        {extra}
      </div>
      <div className="cx-input-wrap">
        <input
          id={id}
          type={shown ? 'text' : 'password'}
          className="cx-input"
          value={value}
          onChange={(e) => {
            setValue(e.target.value)
            setPwdError(null)
          }}
          placeholder={placeholder}
          required
          autoComplete={autoComplete}
        />
        <button
          type="button"
          className="cx-input-tool-btn"
          onClick={() => setShown(!shown)}
          title={shown ? 'Hide password' : 'Show password'}
          aria-label={toggleLabel}
        >
          {shown ? <EyeOff size={16} /> : <Eye size={16} />}
        </button>
      </div>
      {after}
    </div>
  )

  return (
    <div className={embedded ? 'cx-profile-page cx-profile-page--embedded' : 'cx-profile-page'}>
      {!embedded && (
        <>
          {/* ── Breadcrumb ── */}
          <div className="cx-page-breadcrumb">
            <span>Customer Portal</span>
            <span className="cx-page-breadcrumb__sep">/</span>
            <span className="cx-page-breadcrumb__curr">User Profile &amp; Organization</span>
          </div>

          {/* ── Page Header ── */}
          <div className="cx-page-header">
            <div className="cx-page-header__main">
              <h1>User Profile &amp; Organization</h1>
              <p className="cx-page-header__desc">Manage your personal account details, avatar, and role.</p>
            </div>
            <div className="cx-page-header__actions">
              <ButtonLink to="/dashboard/app" variant="ghost" size="sm">
                <ArrowLeft size={15} /> Back to overview
              </ButtonLink>
            </div>
          </div>
        </>
      )}

      {/* ── Section Toolbar ── */}
      <div className="cx-section-toolbar cx-profile-toolbar">
        <div>
          <h2>Profile & Security Settings</h2>
          <p>Manage identity credentials, change your account password, review security status, and inspect session tokens.</p>
        </div>
        <Button variant="secondary" size="sm" onClick={() => setShowJwtModal(true)} className="cx-inspect-jwt-btn">
          <ShieldCheck size={16} /> Inspect JWT Session Token
        </Button>
      </div>

      {/* ── 1. Profile Credentials (full width) ── */}
      <Card className="cx-profile-card" aria-labelledby="cx-prof-creds-title">
          <CardHeader
            id="cx-prof-creds-title"
            title={<span className="cx-title-icon"><UserRound size={17} aria-hidden="true" /> Profile Credentials</span>}
            description="How you appear across the Inferxe console"
            action={<StatusPill tone="success">Verified Tenant</StatusPill>}
          />

          <form className="cx-profile-form" onSubmit={handleSaveProfile} noValidate>
            <div className="cx-profile-identity">
              <div className="cx-profile-avatar" aria-hidden="true">
                {profileAvatar}
              </div>
              <div className="cx-profile-id-text">
                <strong className="cx-profile-name">{profileName || savedName}</strong>
                <small className="cx-profile-org">{orgName}</small>
              </div>
            </div>

            {profileNotice && (
              <div
                className={`cx-alert cx-alert--${profileNotice.tone}`}
                role={profileNotice.tone === 'error' ? 'alert' : 'status'}
              >
                {profileNotice.tone === 'success' ? <Check size={15} aria-hidden="true" /> : <X size={15} aria-hidden="true" />}
                <span>{profileNotice.text}</span>
              </div>
            )}

            {/* Identity fields share one responsive row on wide screens (shared .cx-grid--3) */}
            <div className="cx-grid cx-grid--3 cx-form-fields">
            <div className="cx-field">
              <label htmlFor="cx-prof-fullname">Full Name</label>
              <input
                id="cx-prof-fullname"
                type="text"
                required
                className="cx-input"
                value={profileName}
                maxLength={DISPLAY_NAME_MAX}
                autoComplete="name"
                aria-invalid={nameDirty && Boolean(nameInvalid)}
                aria-describedby={nameDirty && nameInvalid ? 'cx-prof-fullname-error' : undefined}
                onChange={(e) => {
                  setProfileName(e.target.value)
                  setProfileNotice(null)
                }}
              />
              {nameDirty && nameInvalid ? (
                <small id="cx-prof-fullname-error" className="cx-field-hint cx-field-hint--error">{nameInvalid}</small>
              ) : null}
            </div>

            <div className="cx-field">
              <div className="cx-field-label-row">
                <label htmlFor="cx-prof-email">Work Email</label>
                <span className="cx-sso-badge">Managed by SSO</span>
              </div>
              <input
                id="cx-prof-email"
                type="email"
                disabled
                className="cx-input cx-input--disabled"
                value={profileEmail}
                title="Work email is managed by corporate SSO"
              />
              <small className="cx-field-hint">
                Primary work email is governed by corporate SSO authentication. Contact administrator to modify.
              </small>
            </div>

            <div className="cx-field">
              <label htmlFor="cx-prof-role">Access Role</label>
              <input
                id="cx-prof-role"
                type="text"
                disabled
                className="cx-input cx-input--disabled"
                value="Customer Tenant / Infrastructure Operator"
              />
            </div>
            </div>

            <div className="cx-form-actions">
              <Button variant="primary" type="submit" disabled={profileSaving || !nameDirty || Boolean(nameInvalid)}>
                {profileSaving ? 'Saving…' : 'Save Profile Changes'}
              </Button>
            </div>
          </form>
        </Card>

      {/* ── 2. Change Account Password (full width, below Profile Credentials) ── */}
      <Card className="cx-profile-card" aria-labelledby="cx-prof-pwd-title">
          <CardHeader
            id="cx-prof-pwd-title"
            title={<span className="cx-title-icon"><Lock size={17} aria-hidden="true" /> Change Account Password</span>}
            description="Security settings for your sign-in credentials"
            action={<StatusPill tone="neutral">{formattedDate}</StatusPill>}
          />

          <form className="cx-password-form" onSubmit={handlePasswordSubmit}>
            {pwdError && (
              <div className="cx-alert cx-alert--error" role="alert">
                <X size={15} aria-hidden="true" />
                <span>{pwdError}</span>
              </div>
            )}
            {pwdSuccess && (
              <div className="cx-alert cx-alert--success" role="status">
                <Check size={15} aria-hidden="true" />
                <span>{pwdSuccess}</span>
              </div>
            )}

            {/* Current / New / Confirm share one responsive row on wide screens (shared .cx-grid--3) */}
            <div className="cx-grid cx-grid--3 cx-form-fields">
            {passwordField(
              'cx-pwd-current', 'Current Password', currentPassword, setCurrentPassword, showCurrent, setShowCurrent,
              'Enter current password', 'current-password', 'Toggle current password visibility',
              <small className="cx-required-badge">Required</small>,
            )}

            {passwordField(
              'cx-pwd-new', 'New Password', newPassword, setNewPassword, showNew, setShowNew,
              'Enter new password (min. 8 characters)', 'new-password', 'Toggle new password visibility',
              newPassword ? (
                <span className={`cx-pwd-strength-label is-${pwdStrength.tone}`}>Strength: {pwdStrength.label}</span>
              ) : null,
              newPassword ? (
                <div className="cx-pwd-meter-track" aria-hidden="true">
                  <div className={`cx-pwd-meter-fill is-${pwdStrength.tone}`} style={{ width: `${pwdStrength.percent}%` }} />
                </div>
              ) : null,
            )}

            {passwordField(
              'cx-pwd-confirm', 'Confirm New Password', confirmPassword, setConfirmPassword, showConfirm, setShowConfirm,
              'Re-enter new password', 'new-password', 'Toggle confirm password visibility',
              confirmPassword ? (
                <small className={`cx-pwd-match ${rules.matches ? 'is-ok' : 'is-bad'}`}>
                  {rules.matches ? '✓ Matches' : '✗ Does not match'}
                </small>
              ) : null,
            )}
            </div>

            <div className="cx-pwd-checklist">
              <div className={`cx-pwd-check-item ${rules.minLen ? 'is-valid' : ''}`}>
                <span className="cx-pwd-check-dot">{rules.minLen ? '✓' : '•'}</span>
                <span>At least 8 characters long</span>
              </div>
              <div className={`cx-pwd-check-item ${rules.hasNumOrSymbol ? 'is-valid' : ''}`}>
                <span className="cx-pwd-check-dot">{rules.hasNumOrSymbol ? '✓' : '•'}</span>
                <span>Includes at least one number (0-9) or symbol</span>
              </div>
              <div className={`cx-pwd-check-item ${rules.matches ? 'is-valid' : ''}`}>
                <span className="cx-pwd-check-dot">{rules.matches ? '✓' : '•'}</span>
                <span>New password and confirmation match</span>
              </div>
            </div>

            <div className="cx-form-actions">
              <Button variant="primary" type="submit" disabled={pwdSubmitting} className="cx-update-pwd-btn">
                <Lock size={14} />
                {pwdSubmitting ? 'Updating Password...' : 'Update Password'}
              </Button>
              {hasPasswordInput && (
                <Button variant="secondary" type="button" onClick={handleResetPassword} disabled={pwdSubmitting}>
                  Reset
                </Button>
              )}
            </div>
          </form>
        </Card>

      {/* ── 3. Sovereign Tenant Security & Enclave Status (full width, below the password section) ── */}
      <Card className="cx-profile-card cx-enclave-card" aria-labelledby="cx-prof-enclave-title">
        <CardHeader
          id="cx-prof-enclave-title"
          title={<span className="cx-title-icon"><ShieldCheck size={17} aria-hidden="true" /> Sovereign Tenant Security & Enclave Status</span>}
          description="Two-factor authentication, data residency and session security"
          action={<StatusPill tone="neutral">Local Enclave</StatusPill>}
        />

        <div className="cx-enclave-body">
          <div className="cx-enclave-grid">
            <div className="cx-enclave-item">
              <Check size={16} className="cx-enclave-check" aria-hidden="true" />
              <span>Two-Factor Authentication (TOTP) Enabled</span>
              <StatusPill tone="success">Active</StatusPill>
            </div>
            <div className="cx-enclave-item">
              <Check size={16} className="cx-enclave-check" aria-hidden="true" />
              <span>Zero Cross-Border Data Transfer Enforced</span>
              <StatusPill tone="neutral">MeitY SLA</StatusPill>
            </div>
            <div className="cx-enclave-item">
              <Check size={16} className="cx-enclave-check" aria-hidden="true" />
              <span>OpenAI Drop-In SDK Gateway Paired</span>
              <StatusPill tone="success">Active</StatusPill>
            </div>
          </div>

          <div className="cx-enclave-info-box">
            <ShieldCheck size={18} className="cx-enclave-shield" aria-hidden="true" />
            <span>
              Demo profile credentials and authentication tokens are secured in local client storage. Production sessions verify Ed25519 signatures issued by Inferxe Sovereign Auth Enclaves.
            </span>
          </div>

          <div className="cx-enclave-actions">
            <Button variant="secondary" size="sm" onClick={() => setShowJwtModal(true)}>
              View Decoded JWT Claims
            </Button>
          </div>
        </div>
      </Card>

      {/* ── JWT Session Token Inspector (shared accessible dialog) ── */}
      <Dialog
        open={showJwtModal}
        size="wide"
        title="JWT Session Token Inspector"
        onClose={() => setShowJwtModal(false)}
        footer={
          <>
            <Button variant="secondary" size="sm" onClick={handleCopyBearer}>
              <Copy size={14} /> {copiedToken ? 'Copied Token!' : 'Copy Bearer Token'}
            </Button>
            <Button variant="primary" size="sm" onClick={() => setShowJwtModal(false)}>
              Close
            </Button>
          </>
        }
      >
        <p className="cx-jwt-modal-desc">
          Decoded structure of simulated JSON Web Token (RFC 7519) passed via <code>Authorization: Bearer</code>:
        </p>

        <div className="cx-jwt-code-grid">
          <div className="cx-jwt-code-box">
            <span className="cx-jwt-code-title cx-jwt-code-title--cyan">Header (Algorithm & Token Type)</span>
            <pre className="cx-jwt-code-pre">
              {JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: 'inferxe-sovereign-auth-2026-v1' }, null, 2)}
            </pre>
          </div>
          <div className="cx-jwt-code-box">
            <span className="cx-jwt-code-title cx-jwt-code-title--green">Payload (Claims & Scopes)</span>
            <pre className="cx-jwt-code-pre">
              {JSON.stringify({
                sub: 'usr_94a7e2b109c4',
                email: profileEmail,
                name: profileName || savedName,
                org: orgName,
                roles: ['customer', 'tenant_admin'],
                scopes: ['inference:read', 'inference:write', 'gpus:reserve', 'tokens:create'],
                iss: 'https://auth.inferxe.com',
                aud: 'https://api.inferxe.com',
                iat: 1791782400,
                exp: 1791868800,
              }, null, 2)}
            </pre>
          </div>
        </div>

        <div className="cx-enclave-info-box cx-jwt-disclosure">
          <ShieldCheck size={18} className="cx-enclave-shield" aria-hidden="true" />
          <span>
            <strong>Frontend Transparency Disclosure:</strong> This interface demonstrates token verification claims and scopes. No actual cryptographic signing keys or secrets are stored in the client.
          </span>
        </div>
      </Dialog>
    </div>
  )
}
