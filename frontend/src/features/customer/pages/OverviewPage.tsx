/**
 * Overview — the original customer-portal dashboard layout, filled ONLY from real sources:
 *  - name:                 profiles.full_name (GET /api/customer/workspace)
 *  - wallet balance:       8002 GET /api/wallet/balance
 *  - month spend:          completed wallet debits (workspace wallet_transactions)
 *  - running GPUs:         Supabase deployments (workspace)
 *  - announcement strip:   unread platform notices (workspace); dismissing marks them read
 * Burn and hours-left use deployment rates recorded with a currency (deployments.currency).
 * Missing data shows an honest "not available" state.
 */
import { useEffect, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { ArrowRight, CircleDollarSign, Cpu, HardDrive, Plus, RefreshCw, Server, SquareTerminal, Wallet, X, Zap } from 'lucide-react'
import { usePageMeta } from '../../../lib/hooks'
import { useCustomerWorkspace } from '../data/WorkspaceContext'
import { announceNotificationsChanged, fetchGpuDeployments, fetchWalletBalance, markNotificationRead } from '../data/serviceClients'
import { useAsyncResource, useRefreshWhenVisible } from '../data/useAsyncResource'
import { selectBurn, selectDeployments } from '../data/marketplace'
import {
  formatCurrency,
  formatInteger,
  selectLedger,
  selectMonthSpend,
  selectProfileSummary,
} from '../data/selectors'
import { getSection, sectionHref } from '../navigation'
import { signOutToLogin } from '../shell/CustomerShell'
import { UsageAnalyticsSection } from '../ui/UsageAnalyticsSection'
import { Button, ButtonLink, Card, Stat } from '../ui/primitives'
import { ErrorState, Skeleton } from '../ui/states'

/** Broadcast notices (maintenance, platform announcements) feed the announcement strip. */
const isAnnouncement = (type: string | null | undefined) => /ANNOUNCEMENT|MAINTENANCE/i.test(type ?? '')

const QUICK_ACTIONS = [
  { to: '/dashboard/app/gpus', icon: <Cpu size={18} />, label: 'GPU marketplace', hint: 'Browse listed capacity' },
  { to: sectionHref(getSection('developer')), icon: <SquareTerminal size={18} />, label: 'SSH keys & notebooks', hint: 'Keys and sessions' },
  { to: sectionHref(getSection('storage')), icon: <HardDrive size={18} />, label: 'Workspace storage', hint: 'Volumes and capacity' },
  { to: '/dashboard/app/billing', icon: <Wallet size={18} />, label: 'Billing & wallet', hint: 'Balance and transactions' },
] as const

export default function OverviewPage() {
  usePageMeta('Overview', 'Your Inferxe account, GPUs and spend.')
  const { hash } = useLocation()
  const { state, workspace, refresh } = useCustomerWorkspace()
  const wallet = useAsyncResource(fetchWalletBalance, { cacheKey: 'wallet' })
  const gpuDeployments = useAsyncResource(fetchGpuDeployments, { cacheKey: 'gpu-deployments' })
  useRefreshWhenVisible(wallet.refresh)
  useRefreshWhenVisible(gpuDeployments.refresh)
  const [dismissedId, setDismissedId] = useState<string | null>(null)

  useEffect(() => {
    if (hash === '#usage-analytics') {
      document.getElementById('usage-analytics')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }, [hash])

  const profile = workspace ? selectProfileSummary(workspace) : null
  const firstName = profile?.displayName.split(/\s+/)[0]

  if (state.status === 'error' && !workspace) {
    return (
      <>
        <header className="cx-hero">
          <div className="cx-hero__text">
            <h1 className="cx-hero__title">Overview</h1>
          </div>
        </header>
        <Card>
          <ErrorState error={state.error} onRetry={refresh} onSignIn={() => void signOutToLogin()} what="your workspace" />
        </Card>
      </>
    )
  }

  // Cached balance stays visible while refreshing; after a failed refresh it is not shown as current.
  const walletData = wallet.state.status !== 'error' ? wallet.state.data : null
  const liveGpuDeps = gpuDeployments.state.data ?? []
  const deployments = liveGpuDeps.length > 0
    ? liveGpuDeps.map((d) => ({
        id: d.id,
        name: d.name,
        model: d.model_name || d.name,
        gpu: d.gpu_model || 'GPU',
        region: d.region || '-',
        recordedStatus: d.status,
        ratePerHour: d.hourly_rate ?? null,
        hourlyRate: d.hourly_rate ?? 0,
        currency: 'INR',
        createdAt: d.created_at || '',
      }))
    : workspace
      ? selectDeployments(workspace)
      : []
  const running = deployments.filter((d) => (d.recordedStatus ?? '').toLowerCase() === 'running')
  const ledger = workspace ? selectLedger(workspace) : []
  // Currency must be known (wallet or a recorded transaction); otherwise spend is unknown, not ₹0.
  const currency = walletData?.currency ?? ledger.find((e) => e.currency)?.currency ?? null
  const monthSpend = workspace && currency ? selectMonthSpend(ledger, currency) : null
  const notifications = workspace
    ? [...workspace.notifications].sort((a, b) => (Date.parse(b.created_at ?? '') || 0) - (Date.parse(a.created_at ?? '') || 0))
    : []
  const announcement =
    notifications.find((n) => n.is_read !== true && isAnnouncement(n.notification_type) && n.id !== dismissedId) ?? null
  // Burn uses only rates recorded in the wallet's currency; hours-left needs both.
  const burn = currency ? selectBurn(deployments, currency) : { perHour: null, unpriced: running.length }
  const hoursLeft = walletData && burn.perHour ? walletData.balance / burn.perHour : null
  const walletHint =
    wallet.state.status === 'error'
      ? 'Wallet service unavailable'
      : !walletData
        ? 'Loading…'
        : hoursLeft !== null
          ? `≈ ${hoursLeft.toFixed(1)} hrs left at current usage`
          : running.length === 0
            ? 'Nothing billing right now'
            : 'Hourly usage not reported yet'
  const burnHint =
    deployments.length === 0
      ? 'Nothing deployed yet'
      : burn.perHour !== null && currency
        ? `${formatCurrency(burn.perHour, currency)}/hr current burn${burn.unpriced ? ` · ${burn.unpriced} without a rate` : ''}`
        : running.length === 0
          ? 'No GPUs running'
          : 'Hourly cost not reported yet'

  const dismissAnnouncement = async (id: string) => {
    setDismissedId(id)
    try {
      await markNotificationRead(id)
      announceNotificationsChanged()
      refresh()
    } catch {
      // Hidden for this visit; it stays unread on the server and reappears next time.
    }
  }

  return (
    <>
      {/* ── Greeting + primary actions ── */}
      <header className="cx-hero">
        <div className="cx-hero__text">
          <h1 className="cx-hero__title">{firstName ? `Hello, ${firstName}` : 'Overview'}</h1>
          <p className="cx-hero__sub">
            {!workspace
              ? 'Loading your workspace…'
              : running.length > 0
                ? `${formatInteger(running.length)} GPU${running.length === 1 ? '' : 's'} running${burn.perHour !== null && currency ? ` · ${formatCurrency(burn.perHour, currency)}/hr` : ''}`
                : 'No GPUs running right now. Deploy one to get started.'}
          </p>
        </div>
        <div className="cx-hero__actions">
          <Button variant="secondary" onClick={() => { refresh(); wallet.refresh() }} disabled={state.status === 'loading'} aria-label="Refresh overview">
            <RefreshCw size={15} />
          </Button>
          <ButtonLink to={sectionHref(getSection('gpus'))} variant="secondary"><Cpu size={15} /> GPU marketplace</ButtonLink>
          <ButtonLink to={sectionHref(getSection('deployments'))} variant="primary"><Plus size={15} /> Deploy a GPU</ButtonLink>
        </div>
      </header>

      {/* ── Announcement strip: newest unread platform notice, if any ── */}
      {announcement && (
        <div className="cx-announce" role="status">
          <Zap size={15} aria-hidden="true" />
          <span><strong>{announcement.title?.trim() || 'Notice'}</strong>{announcement.detail ? ` ${announcement.detail}` : ''}</span>
          <Link to={sectionHref(getSection('notifications'))} className="cx-announce__link">View</Link>
          <button type="button" className="cx-announce__close" aria-label="Dismiss announcement" onClick={() => void dismissAnnouncement(announcement.id)}>
            <X size={14} />
          </button>
        </div>
      )}

      {/* ── Stat cards ── */}
      <div className="cx-grid cx-grid--3 cx-section">
        <Card className="cx-panel">
          <Stat
            icon={<Wallet size={15} />}
            label="Wallet balance"
            value={walletData ? formatCurrency(walletData.balance, walletData.currency) : null}
            hint={walletHint}
          />
          <Link className="cx-kpi__link" to={`${sectionHref(getSection('billing'))}?add=money`}>Add money · History <ArrowRight size={13} /></Link>
        </Card>
        <Card className="cx-panel">
          {workspace ? (
            <Stat
              icon={<Server size={15} />}
              label="Running GPUs"
              value={<>{formatInteger(running.length)} <span className="cx-of">of {formatInteger(deployments.length)}</span></>}
              hint={burnHint}
            />
          ) : (
            <Skeleton height={64} />
          )}
          <Link className="cx-kpi__link" to={sectionHref(getSection('deployments'))}>Deployments <ArrowRight size={13} /></Link>
        </Card>
        <Card className="cx-panel">
          <Stat
            icon={<CircleDollarSign size={15} />}
            label="Spend this month"
            value={monthSpend === null || !currency ? null : formatCurrency(monthSpend, currency)}
            hint="Completed wallet charges"
          />
          <Link
            className="cx-kpi__link"
            to="/dashboard/app#usage-analytics"
            onClick={() => document.getElementById('usage-analytics')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
          >
            View usage &amp; analytics <ArrowRight size={13} />
          </Link>
        </Card>
      </div>

      {/* ── Quick actions ── */}
      <div className="cx-grid cx-grid--4 cx-section">
        {QUICK_ACTIONS.map((a) => (
          <Link key={a.to} className="cx-plan" to={a.to}>
            <span className="cx-plan__icon" aria-hidden="true">{a.icon}</span>
            <span className="cx-plan__text">
              <strong>{a.label}</strong>
              <small>{a.hint}</small>
            </span>
            <ArrowRight size={16} aria-hidden="true" />
          </Link>
        ))}
      </div>

      {/* ── Usage & Analytics ── */}
      <section className="cx-section" aria-label="Usage & Analytics">
        <UsageAnalyticsSection id="usage-analytics" />
      </section>
    </>
  )
}
