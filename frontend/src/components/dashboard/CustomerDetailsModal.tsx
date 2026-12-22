/**
 * Customer Management → View Details: a centered, tabbed modal for one customer. Real records only:
 * profile and login history (/api/admin/customers/:id), and account, wallet, GPU/LLM usage, plan and audit
 * history (/api/admin/customers/:id/account). Missing data says so; nothing is estimated. Admin actions
 * (wallet credit, plan/trial) require a reason and are recorded server-side in audit_logs.
 */
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Activity, AlertTriangle, Bot, Check, Copy, Cpu, CreditCard, History, Layers, Loader2, Shield, User, Wrench, X } from 'lucide-react'
import {
  creditCustomerWallet,
  fetchCustomerAccount,
  fetchCustomerDetails,
  updateCustomerPlan,
  type ActivityStatus,
  type CustomerAccount,
  type CustomerDetailsRecord,
} from '../../lib/customerService'
import { AccountStatusBadge } from './AccountStatusBadge'

const NA = 'Not available'

function money(amount: number | null | undefined, currency: string | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount) || !currency) return NA
  try {
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency, maximumFractionDigits: 2 }).format(amount)
  } catch {
    return `${amount.toLocaleString('en-IN')} ${currency}`
  }
}

function when(iso: string | null | undefined): string {
  if (!iso) return NA
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? NA : d.toLocaleString()
}

function ago(iso: string | null | undefined): string {
  const t = iso ? Date.parse(iso) : NaN
  if (!Number.isFinite(t)) return ''
  const min = Math.floor((Date.now() - t) / 60000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min}m ago`
  if (min < 1440) return `${Math.floor(min / 60)}h ago`
  return `${Math.floor(min / 1440)}d ago`
}

const num = (n: number | null | undefined) => (n === null || n === undefined ? NA : n.toLocaleString('en-IN'))

/** datetime-local value ↔ ISO */
const toLocalInput = (iso: string | null | undefined) => {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}
const fromLocalInput = (value: string) => (value ? new Date(value).toISOString() : null)

const HISTORY_LABELS: Record<string, string> = {
  'admin.wallet.credited': 'Wallet credited',
  'admin.plan.updated': 'Plan updated',
  'admin.customer.updated': 'Profile updated',
  'admin.customer.invited': 'Customer invited',
}

function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="cdm-section">
      <div className="cdm-section-head">
        <span className="engrave">{title}</span>
        {aside}
      </div>
      <div className="well cdm-well">{children}</div>
    </section>
  )
}

function Row({ label, value, muted }: { label: string; value: ReactNode; muted?: boolean }) {
  return (
    <div className="cdm-row">
      <span style={{ color: 'var(--ink-4)' }}>{label}</span>
      <span style={{ color: muted ? 'var(--ink-4)' : 'var(--ink)', fontWeight: 500, textAlign: 'right' }}>{value}</span>
    </div>
  )
}

function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <div className="well cdm-stat">
      <span className="engrave">{label}</span>
      <strong>{value}</strong>
      {hint ? <small>{hint}</small> : null}
    </div>
  )
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const t = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(t)
  }, [copied])
  return (
    <button
      type="button"
      className="dash-btn-ghost"
      style={{ padding: '2px 5px', borderRadius: 4 }}
      onClick={() => { navigator.clipboard?.writeText(text).catch(() => {}); setCopied(true) }}
      title={label}
      aria-label={label}
    >
      {copied ? <Check size={12} style={{ color: 'var(--cx-accent)' }} /> : <Copy size={12} />}
    </button>
  )
}

const Empty = ({ children }: { children: ReactNode }) => <span style={{ color: 'var(--ink-4)' }}>{children}</span>

const TABS = [
  { id: 'profile', label: 'Customer Profile', icon: User },
  { id: 'access', label: 'Account & Access', icon: Shield },
  { id: 'gpu', label: 'GPU Usage', icon: Cpu },
  { id: 'llm', label: 'LLM Usage', icon: Bot },
  { id: 'wallet', label: 'Wallet & Billing', icon: CreditCard },
  { id: 'plan', label: 'Subscription & Plan', icon: Layers },
  { id: 'activity', label: 'Activity History', icon: History },
  { id: 'actions', label: 'Admin Actions', icon: Wrench },
] as const
type TabId = (typeof TABS)[number]['id']

/**
 * `customerId` may be the list's display ID (cst_…), the full user_id or an email: the details API resolves it.
 * Every account, wallet and plan call then uses the resolved profiles.user_id (details.cognito_sub), never the
 * display ID, which those APIs cannot find.
 */
export function CustomerDetailsModal({
  customerId,
  renderStatusBadge,
  onClose,
}: {
  customerId: string
  renderStatusBadge: (status: ActivityStatus) => ReactNode
  onClose: () => void
}) {
  const [tab, setTab] = useState<TabId>('profile')
  const [details, setDetails] = useState<CustomerDetailsRecord | null>(null)
  const [detailsError, setDetailsError] = useState<string | null>(null)
  const [detailsLoading, setDetailsLoading] = useState(true)
  const [account, setAccount] = useState<CustomerAccount | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const panelRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const userId = details?.cognito_sub ?? null

  const loadAccount = useCallback(async (id: string) => {
    setLoading(true)
    setLoadError(null)
    try {
      setAccount(await fetchCustomerAccount(id))
    } catch (err) {
      setAccount(null)
      setLoadError(err instanceof Error ? err.message : 'Customer account could not be loaded.')
    } finally {
      setLoading(false)
    }
  }, [])

  // Retry and first load: details, then the account for the resolved user_id.
  const loadAll = useCallback(async () => {
    setDetailsLoading(true)
    setDetailsError(null)
    setLoading(true)
    let record: CustomerDetailsRecord
    try {
      record = await fetchCustomerDetails(customerId)
      if (!record?.cognito_sub) throw new Error('Customer record was not found.')
    } catch (err) {
      setDetails(null)
      setAccount(null)
      setDetailsError(err instanceof Error ? err.message : 'Customer details could not be loaded.')
      setDetailsLoading(false)
      setLoading(false)
      return
    }
    setDetails(record)
    setDetailsLoading(false)
    await loadAccount(record.cognito_sub)
  }, [customerId, loadAccount])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  // After an admin action: refresh the account (wallet, plan, audit history) for the same customer.
  const reloadAccount = useCallback(async () => {
    if (userId) await loadAccount(userId)
  }, [userId, loadAccount])

  // Scroll lock, Escape to close, focus moved in and restored on close (same as AuthModal).
  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    panelRef.current?.focus({ preventScroll: true })
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = previousOverflow
      previousFocus?.focus?.()
    }
  }, [])

  const profile = details
  const name = profile?.full_name || 'Name not provided'
  const initials = (profile?.full_name || profile?.email || '?').split(/\s+/).map((n) => n[0]).slice(0, 2).join('').toUpperCase()

  let body: ReactNode
  if (detailsLoading) {
    body = <Loading text="Loading customer record…" />
  } else if (!details || !userId) {
    body = (
      <div className="cdm-center" role="alert">
        <span style={{ color: 'var(--red)' }}>{detailsError ?? 'Customer details could not be loaded.'}</span>
        <button type="button" className="dash-btn-secondary" onClick={() => void loadAll()}>Retry</button>
      </div>
    )
  } else {
    body = (
      <TabBody
        tab={tab}
        userId={userId}
        details={details}
        account={account}
        accountLoading={loading}
        loadError={loadError}
        retry={loadAll}
        reloadAccount={reloadAccount}
        renderStatusBadge={renderStatusBadge}
      />
    )
  }

  return (
    <div className="cdm-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div ref={panelRef} className="cdm-panel glass glass--lift" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} data-testid="customer-details-modal">
        <header className="cdm-header">
          <div className="dash-user-avatar cdm-avatar" aria-hidden="true">{initials}</div>
          <div className="cdm-identity">
            <div className="cdm-title-row">
              <h2 id={titleId} className="cdm-title">{profile ? name : 'Customer details'}</h2>
              {profile?.is_test_account ? <span className="tag tag--clay cdm-test">Test Profile</span> : null}
              {profile ? <AccountStatusBadge status={profile.account_status} /> : null}
              {profile ? renderStatusBadge(profile.activity_status) : null}
            </div>
            {profile ? (
              <div className="cdm-meta">
                <span className="cdm-mono">{profile.email || 'No email'}</span>
                {profile.email ? <CopyButton text={profile.email} label="Copy email address" /> : null}
                <span className="cdm-sep" aria-hidden="true">·</span>
                <span className="cdm-mono" style={{ color: 'var(--ink-3)' }}>ID {profile.customer_id}</span>
                <CopyButton text={profile.customer_id} label="Copy customer ID" />
              </div>
            ) : null}
          </div>
          <button type="button" className="dash-btn-ghost cdm-close" onClick={onClose} aria-label="Close customer details">
            <X size={18} />
          </button>
        </header>

        <nav className="cdm-tabs-wrap">
          <div className="dash-console-tabs cdm-tabs" role="tablist" aria-label="Customer detail sections">
            {TABS.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                role="tab"
                id={`cdm-tab-${id}`}
                aria-selected={tab === id}
                aria-controls="cdm-tabpanel"
                className={`dash-console-tab ${tab === id ? 'is-active' : ''}`}
                onClick={() => setTab(id)}
              >
                <Icon size={14} />
                <span>{label}</span>
              </button>
            ))}
          </div>
        </nav>

        <div className="cdm-body" role="tabpanel" id="cdm-tabpanel" aria-labelledby={`cdm-tab-${tab}`}>
          {body}
        </div>
      </div>
      <style>{MODAL_CSS}</style>
    </div>
  )
}

function Loading({ text }: { text: string }) {
  return (
    <div className="cdm-center" style={{ color: 'var(--ink-4)' }}>
      <Loader2 size={18} className="spin-icon" style={{ color: 'var(--brand-hi)' }} />
      <span>{text}</span>
    </div>
  )
}

function TabBody({
  tab,
  userId,
  details,
  account,
  accountLoading,
  loadError,
  retry,
  reloadAccount,
  renderStatusBadge,
}: {
  tab: TabId
  userId: string
  details: CustomerDetailsRecord
  account: CustomerAccount | null
  accountLoading: boolean
  loadError: string | null
  retry: () => Promise<void>
  reloadAccount: () => Promise<void>
  renderStatusBadge: (status: ActivityStatus) => ReactNode
}) {
  const profile = details
  const warnings = account?.warnings ?? []

  // Tabs backed by /account wait for it; profile/activity tabs render from /details alone.
  const needsAccount = tab !== 'profile' && tab !== 'activity'
  if (needsAccount && !account) {
    if (accountLoading) return <Loading text="Loading customer account…" />
    return (
      <div className="cdm-center" role="alert">
        <span style={{ color: 'var(--red)' }}>{loadError ?? 'Customer account could not be loaded.'}</span>
        <button type="button" className="dash-btn-secondary" onClick={() => void retry()}>Retry</button>
      </div>
    )
  }
  const warningList = warnings.length > 0 && (tab === 'gpu' || tab === 'llm') ? (
    <div className="cdm-warning" role="status">
      <AlertTriangle size={14} />
      <div>{warnings.map((w) => <div key={w}>{w}</div>)}</div>
    </div>
  ) : null

  switch (tab) {
    case 'profile':
      return (
        <div className="cdm-grid">
          <Section title="Personal Information">
            <Row label="Full name" value={profile.full_name || 'Name not provided'} muted={!profile.full_name} />
            <Row label="Email" value={<span className="cdm-mono">{profile.email || NA}</span>} muted={!profile.email} />
            <Row label="Phone number" value={profile.phone_number || 'Not provided'} muted={!profile.phone_number} />
            <Row label="Role" value={<span style={{ textTransform: 'capitalize' }}>{profile.role || NA}</span>} />
            <Row label="Registered" value={`${when(profile.registration_date)}${profile.registration_date ? ` (${ago(profile.registration_date)})` : ''}`} />
            <Row label="Profile last updated" value={when(profile.updated_at)} muted={!profile.updated_at} />
          </Section>
          <Section title="Organization & Identity">
            <Row label="Organization" value={profile.organization || 'Not assigned'} muted={!profile.organization} />
            <Row
              label="Customer ID"
              value={<span className="cdm-inline"><span className="cdm-mono">{profile.customer_id}</span><CopyButton text={profile.customer_id} label="Copy customer ID" /></span>}
            />
            {profile.cognito_sub && profile.cognito_sub !== profile.customer_id ? (
              <Row
                label="Cognito member ID"
                value={<span className="cdm-inline"><span className="cdm-mono">{profile.cognito_sub}</span><CopyButton text={profile.cognito_sub} label="Copy Cognito member ID" /></span>}
              />
            ) : null}
            <Row
              label="Account classification"
              value={<span className={profile.is_test_account ? 'tag tag--clay' : 'tag tag--emerald'} style={{ textTransform: 'none' }}>{profile.is_test_account ? 'Test profile' : 'Real customer'}</span>}
            />
          </Section>
        </div>
      )

    case 'access': {
      const policy = account!.access_policy
      const scope = (mode: string | null, list: string[]) =>
        mode === 'selected' ? (list.length ? list.join(', ') : 'Selected (none chosen)') : mode === 'all' ? 'All' : NA
      const yesNo = (v: boolean | null) => (v === null ? NA : v ? 'Allowed' : 'Blocked')
      return (
        <div className="cdm-grid">
          <Section title="Account Status">
            <Row label="Account status" value={<AccountStatusBadge status={profile.account_status} />} />
            <Row label="Activity status" value={renderStatusBadge(profile.activity_status)} />
            <Row label="Sign-in provider" value={account!.profile.auth_provider ? <span style={{ textTransform: 'capitalize' }}>{account!.profile.auth_provider}</span> : NA} muted={!account!.profile.auth_provider} />
            <Row label="Email verification" value="Not recorded in Inferxe (held by the identity provider)" muted />
            <Row label="Last login" value={profile.last_login_at ? `${when(profile.last_login_at)} (${ago(profile.last_login_at)})` : 'Never'} muted={!profile.last_login_at} />
            <Row label="Last active" value={profile.last_active_at ? `${when(profile.last_active_at)} (${ago(profile.last_active_at)})` : 'No activity recorded'} muted={!profile.last_active_at} />
            <Row label="Recorded logins" value={profile.login_count === null || profile.login_count === undefined ? 'Not recorded' : num(profile.login_count)} />
          </Section>
          <Section title="Permissions & Limits">
            {policy ? (
              <>
                <Row label="API access" value={yesNo(policy.api_access)} />
                <Row label="Analytics access" value={yesNo(policy.analytics_access)} />
                <Row label="Model access" value={scope(policy.model_access, policy.selected_models)} />
                <Row label="Provider access" value={scope(policy.provider_access, policy.selected_providers)} />
                <Row label="Rate limit" value={policy.rate_limit || 'Not set'} muted={!policy.rate_limit} />
              </>
            ) : (
              <Empty>No custom access policy: platform defaults apply.</Empty>
            )}
            <Row label="Monthly spending limit" value={account!.spend.admin_spend_limit === null ? 'No limit set' : money(account!.spend.admin_spend_limit, account!.spend.currency)} muted={account!.spend.admin_spend_limit === null} />
          </Section>
        </div>
      )
    }

    case 'gpu': {
      const gpu = account!.gpu_usage
      const deployments = account!.deployments
      return (
        <div className="cdm-stack">
          {warningList}
          <div className="cdm-stats">
            <Stat label="Deployments" value={num(gpu?.total_deployments ?? deployments.length)} hint={gpu ? `${gpu.active_deployments} active` : undefined} />
            <Stat label="GPU hours" value={gpu?.total_gpu_hours === null || !gpu ? NA : `${gpu.total_gpu_hours.toLocaleString('en-IN')} h`} hint="Recorded runtime" />
            <Stat label="GPU charges" value={gpu ? money(gpu.total_charges_inr, 'INR') : NA} hint="Orders + metered usage" />
          </div>
          <Section title={`Deployments (${deployments.length})`}>
            {deployments.length === 0 ? (
              <Empty>No deployments recorded for this customer.</Empty>
            ) : (
              <div className="dash-console-table-wrap">
                <table className="dash-console-table">
                  <thead><tr><th>Deployment</th><th>GPU</th><th>Region</th><th>Status</th><th>Rate</th><th>Runtime</th><th>Started</th></tr></thead>
                  <tbody>
                    {deployments.map((d) => (
                      <tr key={d.id}>
                        <td><strong style={{ color: 'var(--ink)' }}>{d.name}</strong><small>{d.model ?? NA}</small></td>
                        <td>{d.gpu ?? NA}</td>
                        <td>{d.region ?? NA}</td>
                        <td><span className="tag tag--clay" style={{ textTransform: 'capitalize' }}>{d.status ?? 'No status'}</span></td>
                        <td className="cdm-mono">{d.hourly_rate !== null && d.currency ? `${money(d.hourly_rate, d.currency)}/hr` : 'Not recorded'}</td>
                        <td className="cdm-mono">{d.runtime_hours === null || d.runtime_hours === undefined ? NA : `${d.runtime_hours} h`}</td>
                        <td>{when(d.started_at ?? d.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
          <Section title={`GPU Charges (${gpu?.charges.length ?? 0})`}>
            {!gpu || gpu.charges.length === 0 ? (
              <Empty>No GPU orders or metered GPU usage recorded.</Empty>
            ) : (
              <div className="dash-console-table-wrap">
                <table className="dash-console-table">
                  <thead><tr><th>Item</th><th>Type</th><th>Duration</th><th>Status</th><th>Amount</th><th>Date</th></tr></thead>
                  <tbody>
                    {gpu.charges.map((c) => (
                      <tr key={`${c.kind}-${c.id}`}>
                        <td><strong style={{ color: 'var(--ink)' }}>{c.label}</strong>{c.reference ? <small className="cdm-mono">{c.reference}</small> : null}</td>
                        <td>{c.kind === 'order' ? 'Order' : 'Metered'}</td>
                        <td className="cdm-mono">{c.duration_minutes === null ? NA : `${c.duration_minutes} min`}</td>
                        <td style={{ textTransform: 'capitalize' }}>{c.status.replace(/_/g, ' ')}</td>
                        <td className="cdm-mono">{money(c.amount, c.currency)}</td>
                        <td>{when(c.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
        </div>
      )
    }

    case 'llm': {
      const llm = account!.llm_usage
      // The API server predates customer LLM usage (e.g. a dev server started before the update): say so plainly.
      if (!llm) return <Empty>The API server did not return LLM usage. Restart or redeploy the backend so it serves the current Customer Management API.</Empty>
      return (
        <div className="cdm-stack">
          {warningList}
          <div className="cdm-stats">
            <Stat label="Requests" value={num(llm.total_requests)} hint="Excludes requests that never reached a provider" />
            <Stat label="Successful" value={num(llm.successful_requests ?? null)} />
            <Stat label="Failed" value={num(llm.failed_requests)} />
            <Stat label="Input tokens" value={num(llm.input_tokens)} />
            <Stat label="Output tokens" value={num(llm.output_tokens)} />
            <Stat label="LLM charges" value={money(llm.total_cost_inr, 'INR')} hint="Recorded request cost" />
          </div>
          <Section title={`Models Used (${llm.models.length})`}>
            {llm.models.length === 0 ? (
              <Empty>No LLM requests recorded for this customer.</Empty>
            ) : (
              <div className="dash-console-table-wrap">
                <table className="dash-console-table">
                  <thead><tr><th>Model</th><th>Requests</th><th>Failed</th><th>Input tokens</th><th>Output tokens</th><th>Charges</th><th>Last used</th></tr></thead>
                  <tbody>
                    {llm.models.map((m) => (
                      <tr key={m.model}>
                        <td><strong style={{ color: 'var(--ink)' }}>{m.model}</strong>{m.provider ? <small>{m.provider}</small> : null}</td>
                        <td className="cdm-mono">{num(m.requests)}</td>
                        <td className="cdm-mono">{num(m.failed)}</td>
                        <td className="cdm-mono">{num(m.input_tokens)}</td>
                        <td className="cdm-mono">{num(m.output_tokens)}</td>
                        <td className="cdm-mono">{money(m.cost, 'INR')}</td>
                        <td>{when(m.last_used_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
          <Section title={`Recent Requests (${llm.recent_requests.length})`}>
            {llm.recent_requests.length === 0 ? (
              <Empty>No LLM requests recorded for this customer.</Empty>
            ) : (
              <div className="dash-console-table-wrap">
                <table className="dash-console-table">
                  <thead><tr><th>Model</th><th>Status</th><th>Tokens (in / out)</th><th>Latency</th><th>Cost</th><th>Time</th></tr></thead>
                  <tbody>
                    {llm.recent_requests.map((r) => (
                      <tr key={r.id}>
                        <td><strong style={{ color: 'var(--ink)' }}>{r.model}</strong>{r.provider ? <small>{r.provider}</small> : null}</td>
                        <td style={{ textTransform: 'capitalize', color: r.status === 'success' ? 'var(--ink-2)' : 'var(--red)' }}>{r.status}</td>
                        <td className="cdm-mono">{num(r.input_tokens)} / {num(r.output_tokens)}</td>
                        <td className="cdm-mono">{r.latency_ms === null ? NA : `${num(r.latency_ms)} ms`}</td>
                        <td className="cdm-mono">{money(r.cost, r.currency)}</td>
                        <td>{when(r.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
        </div>
      )
    }

    case 'wallet':
      return <WalletTab account={account!} />

    case 'plan': {
      const plan = account!.plan
      const planHistory = account!.history.filter((h) => h.action === 'admin.plan.updated')
      return (
        <div className="cdm-grid">
          <Section title="Current Plan">
            <Row label="Tier" value={plan?.tier ?? 'No tier assigned'} muted={!plan?.tier} />
            <Row
              label="Trial"
              value={!plan || plan.trial_status === 'none' ? 'No trial' : plan.trial_status === 'active' ? `Active until ${when(plan.trial_ends_at)}` : `Expired ${when(plan.trial_ends_at)}`}
              muted={!plan || plan.trial_status === 'none'}
            />
            {plan?.trial_started_at ? <Row label="Trial started" value={when(plan.trial_started_at)} /> : null}
            <Row label="Plan last changed" value={when(plan?.updated_at)} muted={!plan?.updated_at} />
          </Section>
          <Section title={`Subscription History (${planHistory.length})`}>
            {planHistory.length === 0 ? (
              <Empty>No plan changes recorded.</Empty>
            ) : (
              planHistory.map((h) => (
                <div key={h.id} className="cdm-entry">
                  <div className="cdm-row">
                    <strong style={{ color: 'var(--ink)' }}>{typeof h.details.tier === 'string' && h.details.tier ? `Tier: ${h.details.tier}` : 'Plan updated'}</strong>
                    <span className="cdm-mono" style={{ color: 'var(--ink-4)' }}>{when(h.created_at)}</span>
                  </div>
                  <div style={{ color: 'var(--ink-3)' }}>
                    {h.administrator_email ?? 'Administrator not recorded'}
                    {typeof h.details.reason === 'string' && h.details.reason ? ` · “${h.details.reason}”` : ''}
                  </div>
                </div>
              ))
            )}
          </Section>
        </div>
      )
    }

    case 'activity':
      return (
        <div className="cdm-grid">
          <div className="cdm-stack">
            <Section title="Login History">
              <Row label="Recorded logins" value={details?.login_count === null || details?.login_count === undefined ? 'Not recorded' : num(details.login_count)} />
              <Row label="Last heartbeat" value={profile.last_heartbeat_at ? `${when(profile.last_heartbeat_at)} (${ago(profile.last_heartbeat_at)})` : 'Never'} muted={!profile.last_heartbeat_at} />
              {details?.previous_logins?.length ? (
                details.previous_logins.slice(0, 10).map((ts, i) => (
                  <div key={`${ts}-${i}`} className="cdm-row cdm-mono" style={{ fontSize: '0.74rem' }}>
                    <span style={{ color: i === 0 ? 'var(--cx-accent)' : 'var(--ink-3)' }}>{when(ts)}</span>
                    <span style={{ color: 'var(--ink-4)' }}>{ago(ts)}</span>
                  </div>
                ))
              ) : (
                <Empty>No login timestamps recorded.</Empty>
              )}
            </Section>
            <Section title={`Account Events (${details?.activity_logs?.length ?? 0})`}>
              {!details?.activity_logs?.length ? (
                <Empty>No account events recorded.</Empty>
              ) : (
                details.activity_logs.map((log) => (
                  <div key={log.id} className="cdm-entry" style={{ display: 'flex', gap: 10 }}>
                    <Activity size={14} style={{ color: log.event_type === 'login' ? 'var(--cx-accent)' : 'var(--cx-info)', marginTop: 2, flexShrink: 0 }} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div className="cdm-row">
                        <strong style={{ textTransform: 'capitalize', color: 'var(--ink)' }}>{log.event_type.replace(/_/g, ' ')}</strong>
                        <span style={{ color: 'var(--ink-4)', fontSize: '0.72rem' }}>{when(log.event_timestamp)}</span>
                      </div>
                      {log.metadata && Object.keys(log.metadata).length > 0 ? (
                        <div className="cdm-mono" style={{ fontSize: '0.72rem', color: 'var(--ink-3)', overflowWrap: 'anywhere' }}>{JSON.stringify(log.metadata)}</div>
                      ) : null}
                    </div>
                  </div>
                ))
              )}
            </Section>
          </div>
          <AuditHistory account={account} loading={accountLoading} />
        </div>
      )

    case 'actions':
      return (
        <div className="cdm-grid">
          <Section title="Credit Wallet">
            <Row label="Current balance" value={account!.wallet ? money(account!.wallet.balance, account!.wallet.currency) : 'No wallet yet'} muted={!account!.wallet} />
            <CreditForm customerId={userId} currency={account!.wallet?.currency ?? 'INR'} onCredited={reloadAccount} />
          </Section>
          <Section title="Assign Plan & Trial">
            <PlanForm key={account!.plan?.updated_at ?? 'none'} customerId={userId} plan={account!.plan} onSaved={reloadAccount} />
          </Section>
        </div>
      )
  }
}

function AuditHistory({ account, loading }: { account: CustomerAccount | null; loading: boolean }) {
  return (
    <Section title="Administrator Audit History">
      {!account ? (
        <Empty>{loading ? 'Loading audit history…' : 'Audit history could not be loaded.'}</Empty>
      ) : account.history.length === 0 ? (
        <Empty>No administrator changes recorded.</Empty>
      ) : (
        account.history.map((h) => (
          <div key={h.id} className="cdm-entry">
            <div className="cdm-row">
              <strong style={{ color: 'var(--ink)' }}>{HISTORY_LABELS[h.action] ?? h.action}</strong>
              <span className="cdm-mono" style={{ color: 'var(--ink-4)' }}>{when(h.created_at)}</span>
            </div>
            <div style={{ color: 'var(--ink-3)' }}>
              {h.administrator_email ?? 'Administrator not recorded'}
              {typeof h.details.amount === 'number' ? ` · ${money(h.details.amount, typeof h.details.currency === 'string' ? h.details.currency : 'INR')}` : ''}
              {typeof h.details.reason === 'string' && h.details.reason ? ` · “${h.details.reason}”` : ''}
            </div>
          </div>
        ))
      )}
    </Section>
  )
}

function WalletTab({ account }: { account: CustomerAccount }) {
  const [txFilter, setTxFilter] = useState<'all' | 'top_up' | 'refund' | 'failed'>('all')
  const { wallet, spend } = account
  const paymentOrders = account.payment_orders ?? []
  const filteredTransactions = account.transactions.filter((t) => {
    if (txFilter === 'failed') return (t.status ?? '').toLowerCase() === 'failed'
    if (txFilter === 'top_up') return (t.type ?? '').toLowerCase() === 'top_up' && (t.status ?? '').toLowerCase() !== 'failed'
    if (txFilter === 'refund') return (t.type ?? '').toLowerCase() === 'refund' && (t.status ?? '').toLowerCase() !== 'failed'
    return true
  })
  const failedTxCount = account.transactions.filter((t) => (t.status ?? '').toLowerCase() === 'failed').length
  const failedPaymentCount = paymentOrders.filter((p) => (p.status ?? '').toLowerCase() === 'failed').length
  const limitUsed = spend.admin_spend_limit ? Math.min(100, Math.round((spend.this_month / spend.admin_spend_limit) * 100)) : null

  return (
    <div className="cdm-stack" data-testid="customer-account-panel">
      <div className="cdm-stats">
        <Stat label="Wallet balance" value={wallet ? money(wallet.balance, wallet.currency) : 'No wallet yet'} hint={wallet?.updated_at ? `Updated ${ago(wallet.updated_at)}` : undefined} />
        <Stat label="Spent this month" value={money(spend.this_month, spend.currency)} hint={limitUsed !== null ? `${limitUsed}% of limit` : undefined} />
        <Stat label="Spending limit" value={spend.admin_spend_limit === null ? 'No limit set' : money(spend.admin_spend_limit, spend.currency)} />
        <Stat label="Customer budget" value={spend.customer_budget === null ? 'Not set' : money(spend.customer_budget, spend.currency)} />
      </div>
      <p className="cdm-note">The wallet is shared across GPU and LLM usage. Low-balance level: {wallet?.low_balance_alert_level ?? NA}.</p>
      <div className="cdm-grid">
        <Section
          title={`Wallet Transactions (${account.transactions.length}${failedTxCount > 0 ? ` · ${failedTxCount} failed` : ''})`}
          aside={
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {(['all', 'top_up', 'refund', 'failed'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  className={txFilter === k ? 'dash-btn-primary' : 'dash-btn-secondary'}
                  style={{ padding: '3px 9px', fontSize: '0.7rem' }}
                  aria-pressed={txFilter === k}
                  onClick={() => setTxFilter(k)}
                >
                  {k === 'all' ? 'All' : k === 'top_up' ? 'Top-ups' : k === 'refund' ? 'Refunds' : `Failed (${failedTxCount})`}
                </button>
              ))}
            </div>
          }
        >
          {filteredTransactions.length === 0 ? (
            <Empty>No wallet transactions match this filter.</Empty>
          ) : (
            <div className="cdm-scroll">
              {filteredTransactions.map((t) => {
                const isFailed = (t.status ?? '').toLowerCase() === 'failed'
                return (
                  <div key={t.id} className="cdm-row cdm-entry" style={{ fontSize: '0.76rem' }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ color: isFailed ? 'var(--red)' : 'var(--ink)' }}>{t.description ?? t.type ?? 'Transaction'}</div>
                      <div className="cdm-mono" style={{ color: 'var(--ink-4)', overflowWrap: 'anywhere' }}>
                        {when(t.created_at)}
                        {t.status ? ` · ${t.status}` : ''}
                        {t.id ? ` · ${t.id}` : ''}
                      </div>
                    </div>
                    <span className="cdm-mono" style={{ color: isFailed ? 'var(--red)' : t.direction === 'credit' ? '#a3e635' : 'var(--ink-2)', whiteSpace: 'nowrap' }}>
                      {t.direction === 'credit' ? '+' : t.direction === 'debit' ? '−' : ''}
                      {money(t.amount === null ? null : Math.abs(t.amount), t.currency)}
                    </span>
                  </div>
                )
              })}
            </div>
          )}
        </Section>
        <Section title={`Payment Gateway Orders (${paymentOrders.length}${failedPaymentCount > 0 ? ` · ${failedPaymentCount} failed` : ''})`}>
          {paymentOrders.length === 0 ? (
            <Empty>No gateway payment orders recorded.</Empty>
          ) : (
            <div className="cdm-scroll">
              {paymentOrders.map((p) => (
                <div key={p.id} className="cdm-row cdm-entry" style={{ fontSize: '0.76rem' }}>
                  <div style={{ minWidth: 0 }}>
                    <div className="cdm-mono" style={{ color: 'var(--ink)' }}>{p.id} · {(p.gateway ?? 'paytm').toUpperCase()}</div>
                    <div style={{ color: 'var(--ink-4)', fontSize: '0.72rem' }}>
                      {when(p.created_at)}
                      {p.gateway_txn_id ? ` · TXN ${p.gateway_txn_id}` : ''}
                      {p.result_message ? ` · ${p.result_message}` : ''}
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div className="cdm-mono" style={{ color: p.status === 'success' ? '#a3e635' : p.status === 'failed' ? 'var(--red)' : 'var(--ink)' }}>{money(p.amount, p.currency)}</div>
                    <div style={{ fontSize: '0.7rem', textTransform: 'capitalize', color: p.status === 'failed' ? 'var(--red)' : 'var(--ink-4)' }}>{p.status ?? 'unknown'}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Section>
      </div>
    </div>
  )
}

const MODAL_CSS = `
  .cdm-backdrop {
    position: fixed; inset: 0; z-index: 999;
    background: rgba(0, 0, 0, 0.65); backdrop-filter: blur(4px);
    display: flex; align-items: center; justify-content: center; padding: 3vh 2vw;
    animation: cdmFade 0.2s ease-out;
  }
  .cdm-panel {
    width: min(1200px, 90vw); height: min(90vh, 960px);
    display: flex; flex-direction: column; overflow: hidden; outline: none;
    background: var(--card, #0f1d16);
    border: 1px solid var(--line, rgba(80, 227, 150, 0.15)); border-radius: 14px;
    box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
    animation: cdmRise 0.25s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .cdm-header { display: flex; align-items: center; gap: 14px; padding: 18px 22px; border-bottom: 1px solid var(--line, rgba(255,255,255,0.08)); }
  .cdm-avatar { width: 48px; height: 48px; font-size: 1rem; font-weight: 700; background: var(--cx-accent); color: var(--cx-surface); flex-shrink: 0; }
  .cdm-identity { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
  .cdm-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .cdm-title { margin: 0; font-size: 1.2rem; font-weight: 600; color: var(--ink); }
  .cdm-test { font-size: 0.68rem; color: var(--cx-warn); }
  .cdm-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 0.8rem; color: var(--ink-2); }
  .cdm-sep { color: var(--ink-4); }
  .cdm-mono { font-family: var(--font-mono); }
  .cdm-inline { display: inline-flex; align-items: center; gap: 6px; overflow-wrap: anywhere; }
  .cdm-close { padding: 8px; border-radius: 50%; align-self: flex-start; }
  .cdm-tabs-wrap { padding: 12px 22px; border-bottom: 1px solid var(--line, rgba(255,255,255,0.08)); overflow-x: auto; }
  .cdm-tabs { flex-wrap: wrap; }
  .cdm-body { flex: 1; overflow-y: auto; padding: 20px 22px 26px; font-size: 0.8rem; }
  .cdm-center { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; padding: 60px 20px; text-align: center; }
  .cdm-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr)); gap: 18px; align-items: start; }
  .cdm-stack { display: flex; flex-direction: column; gap: 18px; min-width: 0; }
  .cdm-section { min-width: 0; }
  .cdm-section-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-bottom: 8px; }
  .cdm-section-head .engrave { font-size: 0.72rem; letter-spacing: 0.08em; }
  .cdm-well { padding: 12px 14px; border-radius: 8px; display: flex; flex-direction: column; gap: 8px; }
  .cdm-row { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
  .cdm-entry { padding-bottom: 6px; border-bottom: 1px solid rgba(255,255,255,0.04); font-size: 0.76rem; }
  .cdm-scroll { display: flex; flex-direction: column; gap: 6px; max-height: 340px; overflow-y: auto; }
  .cdm-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }
  .cdm-stat { padding: 12px 14px; border-radius: 8px; display: flex; flex-direction: column; gap: 4px; }
  .cdm-stat .engrave { font-size: 0.66rem; letter-spacing: 0.08em; }
  .cdm-stat strong { font-size: 1.15rem; color: var(--ink); font-family: var(--font-mono); }
  .cdm-stat small { color: var(--ink-4); font-size: 0.7rem; }
  .cdm-note { margin: 0; color: var(--ink-4); font-size: 0.74rem; }
  .cdm-warning { display: flex; gap: 8px; align-items: flex-start; padding: 10px 12px; border-radius: 8px; font-size: 0.76rem; color: var(--cx-warn, #fbbf24); background: rgba(245, 158, 11, 0.08); border: 1px solid rgba(245, 158, 11, 0.25); }
  @media (max-width: 720px) {
    .cdm-backdrop { padding: 0; }
    .cdm-panel { width: 100vw; height: 100vh; border-radius: 0; }
    .cdm-grid { grid-template-columns: 1fr; }
    .cdm-tabs { flex-wrap: nowrap; }
  }
  @keyframes cdmFade { from { opacity: 0; } to { opacity: 1; } }
  @keyframes cdmRise { from { opacity: 0; transform: translateY(12px) scale(0.985); } to { opacity: 1; transform: none; } }
  @media (prefers-reduced-motion: reduce) { .cdm-backdrop, .cdm-panel { animation: none; } }
`

function PlanForm({ customerId, plan, onSaved }: { customerId: string; plan: CustomerAccount['plan']; onSaved: () => void }) {
  const ids = { tier: useId(), start: useId(), end: useId(), reason: useId() }
  const [tier, setTier] = useState(plan?.tier ?? '')
  const [start, setStart] = useState(toLocalInput(plan?.trial_started_at))
  const [end, setEnd] = useState(toLocalInput(plan?.trial_ends_at))
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setMessage(null)
    if (reason.trim().length < 3) return setMessage({ ok: false, text: 'Please give a reason (at least 3 characters).' })
    if (start && !end) return setMessage({ ok: false, text: 'A trial needs an end date.' })
    if (start && end && new Date(end) <= new Date(start)) return setMessage({ ok: false, text: 'Trial end must be after the trial start.' })
    setBusy(true)
    try {
      await updateCustomerPlan(customerId, {
        tier: tier.trim() || null,
        trial_started_at: fromLocalInput(start),
        trial_ends_at: fromLocalInput(end),
        reason: reason.trim(),
      })
      setReason('')
      setMessage({ ok: true, text: 'Plan saved and recorded in the audit history.' })
      onSaved()
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : 'The plan could not be saved.' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 6 }} aria-label="Assign plan and trial">
      <div className="dash-field">
        <label htmlFor={ids.tier} className="dash-label"><span>Tier</span></label>
        <input id={ids.tier} className="dash-input" value={tier} maxLength={64} onChange={(e) => setTier(e.target.value)} placeholder="e.g. Starter, Enterprise (leave empty for none)" />
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <div className="dash-field" style={{ flex: 1 }}>
          <label htmlFor={ids.start} className="dash-label"><span>Trial start</span></label>
          <input id={ids.start} type="datetime-local" className="dash-input" value={start} onChange={(e) => setStart(e.target.value)} />
        </div>
        <div className="dash-field" style={{ flex: 1 }}>
          <label htmlFor={ids.end} className="dash-label"><span>Trial end</span></label>
          <input id={ids.end} type="datetime-local" className="dash-input" value={end} onChange={(e) => setEnd(e.target.value)} />
        </div>
      </div>
      <div className="dash-field">
        <label htmlFor={ids.reason} className="dash-label"><span>Reason (audit history)</span></label>
        <input id={ids.reason} className="dash-input" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder="Why is the plan changing?" />
      </div>
      {message ? <span role={message.ok ? 'status' : 'alert'} style={{ color: message.ok ? '#a3e635' : 'var(--red)' }}>{message.text}</span> : null}
      <button type="submit" className="dash-btn-secondary" disabled={busy}>{busy ? 'Saving…' : 'Save plan & trial'}</button>
    </form>
  )
}

function CreditForm({ customerId, currency, onCredited }: { customerId: string; currency: string; onCredited: () => void }) {
  const ids = { amount: useId(), reason: useId() }
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  // One key per intended credit: a double-click or retry of the same credit is applied once.
  const [idempotencyKey, setIdempotencyKey] = useState(() => `admin_credit_${crypto.randomUUID()}`)

  const value = Number(amount)
  const valid = Number.isFinite(value) && value > 0 && value <= 1_000_000 && reason.trim().length >= 3

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setMessage(null)
    if (!valid) return setMessage({ ok: false, text: 'Enter an amount between 0 and 10,00,000 and a reason (at least 3 characters).' })
    if (!confirming) return setConfirming(true)
    setBusy(true)
    try {
      const result = await creditCustomerWallet(customerId, Math.round(value * 100) / 100, reason.trim(), idempotencyKey)
      setMessage(
        result.status === 'skipped'
          ? { ok: true, text: 'This credit was already applied; it was not added twice.' }
          : { ok: true, text: `Credited ${money(value, currency)}. Recorded in the audit history.` },
      )
      setAmount('')
      setReason('')
      setIdempotencyKey(`admin_credit_${crypto.randomUUID()}`)
      onCredited()
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : 'The wallet could not be credited.' })
    } finally {
      setBusy(false)
      setConfirming(false)
    }
  }

  return (
    <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 8 }} aria-label="Credit customer wallet">
      <div style={{ display: 'flex', gap: 8 }}>
        <div className="dash-field" style={{ flex: 1 }}>
          <label htmlFor={ids.amount} className="dash-label"><span>Amount ({currency})</span></label>
          <input id={ids.amount} className="dash-input" inputMode="decimal" value={amount} onChange={(e) => { setAmount(e.target.value); setConfirming(false) }} placeholder="e.g. 500" />
        </div>
        <div className="dash-field" style={{ flex: 2 }}>
          <label htmlFor={ids.reason} className="dash-label"><span>Reason (audit history)</span></label>
          <input id={ids.reason} className="dash-input" value={reason} maxLength={500} onChange={(e) => { setReason(e.target.value); setConfirming(false) }} placeholder="e.g. Bank transfer #1234 received" />
        </div>
      </div>
      {message ? <span role={message.ok ? 'status' : 'alert'} style={{ color: message.ok ? '#a3e635' : 'var(--red)' }}>{message.text}</span> : null}
      <button type="submit" className={confirming ? 'dash-btn-primary' : 'dash-btn-secondary'} disabled={busy}>
        {busy ? 'Crediting…' : confirming ? `Confirm credit of ${money(value, currency)}` : 'Credit wallet'}
      </button>
    </form>
  )
}
