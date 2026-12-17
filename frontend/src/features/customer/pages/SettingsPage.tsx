/**
 * Unified Settings — consolidates Account Settings (ProfilePage) and Workspace Settings
 * (workspace preferences, quotas, organization & team directory links) into one navigation target.
 */
import { useEffect, useState, type FormEvent } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router-dom'
import { ArrowLeft, Building2, Check, HelpCircle, LogOut, ShieldCheck, SlidersHorizontal, UserRound } from 'lucide-react'
import { usePageMeta } from '../../../lib/hooks'
import { formatDate, formatInteger, humaniseCode, selectProfileSummary, toFiniteNumber } from '../data/selectors'
import { useCustomerWorkspace } from '../data/WorkspaceContext'
import { CONSOLE_BASE, getSection } from '../navigation'
import { signOutToLogin } from '../shell/CustomerShell'
import { Button, ButtonLink, Card, CardHeader, StatusPill } from '../ui/primitives'
import { ErrorState, LoadingBlock } from '../ui/states'
import HelpPage from './HelpPage'
import ProfilePage from './ProfilePage'

export const SETTINGS_STORAGE_KEY = 'inferxe_workspace_settings_v1'

export interface WorkspaceSettingsData {
  spendingLimit: string
  corsOrigins: string
  spendingAlerts: boolean
  weeklyReport: boolean
}

export const DEFAULT_WORKSPACE_SETTINGS: WorkspaceSettingsData = {
  spendingLimit: '10000',
  corsOrigins: 'https://app.novatech.ai, http://localhost:3000',
  spendingAlerts: true,
  weeklyReport: false,
}

export function getLocalWorkspaceSettings(): WorkspaceSettingsData {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY)
    if (!raw) return DEFAULT_WORKSPACE_SETTINGS
    return { ...DEFAULT_WORKSPACE_SETTINGS, ...JSON.parse(raw) }
  } catch {
    return DEFAULT_WORKSPACE_SETTINGS
  }
}

export function saveLocalWorkspaceSettings(settings: WorkspaceSettingsData): void {
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings))
    window.dispatchEvent(new CustomEvent('inferxe_workspace_settings_changed', { detail: settings }))
  } catch {}
}

export type SettingsTab = 'account' | 'workspace' | 'help'

function resolveSettingsTab(searchParams: URLSearchParams, pathname: string, hash: string): SettingsTab {
  const param = (searchParams.get('section') || searchParams.get('tab') || '').trim().toLowerCase()
  if (param === 'help' || param === 'chatbot' || param === 'faq' || param === 'support') return 'help'
  if (param === 'workspace' || param === 'organization' || param === 'quotas') return 'workspace'
  if (param === 'account' || param === 'profile') return 'account'
  const cleanHash = hash.replace(/^#/, '').trim().toLowerCase()
  if (cleanHash === 'help' || cleanHash === 'chatbot' || cleanHash === 'faq') return 'help'
  if (cleanHash === 'workspace') return 'workspace'
  if (cleanHash === 'account') return 'account'
  const tail = pathname.replace(/\/+$/, '').split('/').pop()?.toLowerCase()
  if (tail === 'help' || tail === 'chatbot' || tail === 'faq') return 'help'
  if (tail === 'workspace' || tail === 'quotas') return 'workspace'
  return 'account'
}

function WorkspaceSettingsSection() {
  const { state, workspace, refresh } = useCustomerWorkspace()

  // ── Workspace preferences ──
  const [prefs] = useState<WorkspaceSettingsData>(() => getLocalWorkspaceSettings())
  const [spendingLimit, setSpendingLimit] = useState(prefs.spendingLimit)
  const [corsOrigins, setCorsOrigins] = useState(prefs.corsOrigins)
  const [spendingAlerts, setSpendingAlerts] = useState(prefs.spendingAlerts)
  const [weeklyReport, setWeeklyReport] = useState(prefs.weeklyReport)
  const [prefsSuccess, setPrefsSuccess] = useState<string | null>(null)
  const [signingOut, setSigningOut] = useState(false)

  const handleSavePreferences = (e: FormEvent) => {
    e.preventDefault()
    const updated: WorkspaceSettingsData = {
      spendingLimit: spendingLimit.trim() || '10000',
      corsOrigins: corsOrigins.trim() || 'https://app.novatech.ai, http://localhost:3000',
      spendingAlerts,
      weeklyReport,
    }
    saveLocalWorkspaceSettings(updated)
    setPrefsSuccess('Workspace preferences saved successfully.')
    setTimeout(() => setPrefsSuccess(null), 4000)
  }

  // ── Organization & account (workspace-level) ──
  const profile = workspace ? selectProfileSummary(workspace) : null
  const org = profile?.organization ?? null
  const policy = workspace?.user_access_policies[0] ?? null
  const spendLimit = toFiniteNumber(policy?.monthly_spend_limit)
  const rateLimit = toFiniteNumber(policy?.rate_limit)

  if (state.status === 'error' && !workspace) {
    return (
      <Card>
        <ErrorState error={state.error} onRetry={refresh} onSignIn={() => void signOutToLogin()} what="your settings" />
      </Card>
    )
  }

  return (
    <div className="cx-settings-section">
      {/* ── 1. Workspace Preferences (full width) ── */}
      <Card className="cx-settings-card" aria-labelledby="cx-prefs-title">
        <CardHeader
          id="cx-prefs-title"
          title={<span className="cx-title-icon"><SlidersHorizontal size={17} aria-hidden="true" /> Workspace Preferences</span>}
          description="Spending limits, API access and workspace notifications"
          action={<StatusPill tone="neutral">Local settings</StatusPill>}
        />

        {prefsSuccess && (
          <div className="cx-alert cx-alert--success" role="status">
            <Check size={15} aria-hidden="true" />
            <span>{prefsSuccess}</span>
          </div>
        )}

        <form className="cx-settings-form" onSubmit={handleSavePreferences}>
          <div className="cx-grid cx-grid--2 cx-form-fields">
            <div className="cx-field">
              <label htmlFor="cx-monthly-limit">Monthly Spending Limit (₹)</label>
              <input
                id="cx-monthly-limit"
                type="text"
                inputMode="numeric"
                className="cx-input"
                value={spendingLimit}
                onChange={(e) => setSpendingLimit(e.target.value)}
                placeholder="10000"
              />
            </div>

            <div className="cx-field">
              <label htmlFor="cx-cors-origins">Allowed API CORS Origins</label>
              <input
                id="cx-cors-origins"
                type="text"
                className="cx-input"
                value={corsOrigins}
                onChange={(e) => setCorsOrigins(e.target.value)}
                placeholder="https://app.novatech.ai, http://localhost:3000"
              />
            </div>
          </div>

          <label className="cx-settings-check-box" htmlFor="cx-spending-alerts">
            <span className="cx-settings-check-info">
              <span className="cx-settings-check-title">Spending &amp; Over-quota Notifications</span>
              <span className="cx-settings-check-desc">Receive email alerts when usage approaches 80% and 100% of budget.</span>
            </span>
            <input
              type="checkbox"
              id="cx-spending-alerts"
              checked={spendingAlerts}
              onChange={(e) => setSpendingAlerts(e.target.checked)}
              className="cx-settings-checkbox"
              aria-label="Spending & Over-quota Notifications"
            />
          </label>

          <label className="cx-settings-check-box" htmlFor="cx-weekly-report">
            <span className="cx-settings-check-info">
              <span className="cx-settings-check-title">Weekly Summary Telemetry Report</span>
              <span className="cx-settings-check-desc">Aggregated latency, token counts and spend emailed weekly.</span>
            </span>
            <input
              type="checkbox"
              id="cx-weekly-report"
              checked={weeklyReport}
              onChange={(e) => setWeeklyReport(e.target.checked)}
              className="cx-settings-checkbox"
              aria-label="Weekly Summary Telemetry Report"
            />
          </label>

          <p className="cx-settings-notice">
            <ShieldCheck size={16} className="cx-accent-icon" aria-hidden="true" />
            <span>
              Organization user accounts and role definitions can be managed in the{' '}
              <Link to="/dashboard/users" className="cx-link-underlined">
                Users Directory
              </Link>
              .
            </span>
          </p>

          <div className="cx-form-actions">
            <Button variant="primary" type="submit" className="cx-save-prefs-btn">
              Save Preferences
            </Button>
          </div>
        </form>
      </Card>

      {/* ── 2. Organization & Account (full width, below Workspace Preferences) ── */}
      <Card className="cx-settings-card" aria-labelledby="cx-org-title">
        <CardHeader
          id="cx-org-title"
          title={<span className="cx-title-icon"><Building2 size={17} aria-hidden="true" /> Organization &amp; Account</span>}
          description="Workspace status and limits"
        />
        {!workspace ? (
          <LoadingBlock lines={3} label="Loading organization" />
        ) : (
          <dl className="cx-kv">
            <dt>Organization Name</dt>
            <dd>{org?.name ?? 'Customer Workspace'}</dd>
            <dt>Status</dt>
            <dd>
              <StatusPill tone={profile?.isActive ? 'success' : 'warning'} dot>
                {profile?.isActive ? 'Active' : humaniseCode(profile?.status) || 'Inactive'}
              </StatusPill>
            </dd>
            <dt>Account limits</dt>
            <dd>
              {!policy
                ? 'Default limits'
                : [
                    spendLimit !== null ? `Monthly spend limit ${formatInteger(spendLimit)}` : null,
                    rateLimit !== null ? `Rate limit ${formatInteger(rateLimit)}` : null,
                  ].filter(Boolean).join(' · ') || 'Default limits'}
            </dd>
            <dt>Created</dt>
            <dd>{org?.created_at ? formatDate(org.created_at) : 'Active'}</dd>
          </dl>
        )}
        <div className="cx-form-actions cx-form-actions--start">
          <Button
            variant="danger"
            disabled={signingOut}
            onClick={() => {
              setSigningOut(true)
              void signOutToLogin()
            }}
          >
            <LogOut size={15} /> {signingOut ? 'Signing out…' : 'Sign out'}
          </Button>
        </div>
      </Card>
    </div>
  )
}

export default function SettingsPage() {
  const section = getSection('settings')
  usePageMeta('Settings · Inferxe', section.description)
  const location = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  const resolvedFromUrl = resolveSettingsTab(searchParams, location.pathname, location.hash)
  const [activeTab, setActiveTab] = useState<SettingsTab>(resolvedFromUrl)

  useEffect(() => {
    setActiveTab(resolvedFromUrl)
  }, [resolvedFromUrl])

  const selectTab = (next: SettingsTab) => {
    setActiveTab(next)
    const nextParams = new URLSearchParams(searchParams)
    nextParams.set('section', next)
    nextParams.delete('tab')
    setSearchParams(nextParams, { replace: true })
  }

  const activeLabel =
    activeTab === 'account'
      ? 'Account Settings'
      : activeTab === 'workspace'
        ? 'Workspace Settings'
        : 'Chatbot & Help'

  return (
    <div className="cx-settings-page">
      {/* ── Breadcrumb ── */}
      <div className="cx-page-breadcrumb">
        <span>Customer Portal</span>
        <span className="cx-page-breadcrumb__sep">/</span>
        <span>Settings</span>
        <span className="cx-page-breadcrumb__sep">/</span>
        <span className="cx-page-breadcrumb__curr">{activeLabel}</span>
      </div>

      {/* ── Page Header ── */}
      <div className="cx-page-header">
        <div className="cx-page-header__main">
          <h1>Settings</h1>
          <p className="cx-page-header__desc">
            {section.description}
          </p>
        </div>
        <div className="cx-page-header__actions">
          <ButtonLink to={CONSOLE_BASE} variant="ghost" size="sm">
            <ArrowLeft size={15} /> Back to overview
          </ButtonLink>
        </div>
      </div>

      {/* ── Settings Section Tabs ── */}
      <div className="cx-settings-tabs-bar">
        <div className="cx-seg cx-settings-tabs" role="tablist" aria-label="Settings sections">
          <button
            type="button"
            role="tab"
            id="cx-settings-tab-account"
            aria-selected={activeTab === 'account'}
            aria-controls="cx-settings-panel-account"
            className={`cx-seg__opt cx-settings-tab${activeTab === 'account' ? ' is-active' : ''}`}
            onClick={() => selectTab('account')}
          >
            <UserRound size={15} aria-hidden="true" />
            <span>Account Settings</span>
          </button>
          <button
            type="button"
            role="tab"
            id="cx-settings-tab-workspace"
            aria-selected={activeTab === 'workspace'}
            aria-controls="cx-settings-panel-workspace"
            className={`cx-seg__opt cx-settings-tab${activeTab === 'workspace' ? ' is-active' : ''}`}
            onClick={() => selectTab('workspace')}
          >
            <Building2 size={15} aria-hidden="true" />
            <span>Workspace Settings</span>
          </button>
          <button
            type="button"
            role="tab"
            id="cx-settings-tab-help"
            aria-selected={activeTab === 'help'}
            aria-controls="cx-settings-panel-help"
            className={`cx-seg__opt cx-settings-tab${activeTab === 'help' ? ' is-active' : ''}`}
            onClick={() => selectTab('help')}
          >
            <HelpCircle size={15} aria-hidden="true" />
            <span>Chatbot &amp; Help</span>
          </button>
        </div>
      </div>

      {activeTab === 'account' ? (
        <div
          id="cx-settings-panel-account"
          role="tabpanel"
          aria-labelledby="cx-settings-tab-account"
        >
          <ProfilePage embedded />
        </div>
      ) : activeTab === 'workspace' ? (
        <div
          id="cx-settings-panel-workspace"
          role="tabpanel"
          aria-labelledby="cx-settings-tab-workspace"
        >
          <WorkspaceSettingsSection />
        </div>
      ) : (
        <div
          id="cx-settings-panel-help"
          role="tabpanel"
          aria-labelledby="cx-settings-tab-help"
        >
          <HelpPage embedded />
        </div>
      )}
    </div>
  )
}
