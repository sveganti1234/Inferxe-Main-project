/**
 * Usage & Analytics — GPU portal only.
 * Unique burn / hours-left / GPU-type breakdown from workspace records.
 * Does not repeat Overview wallet / running / spend cards or a second fleet table.
 */
import { useMemo } from 'react'
import { Server, Timer } from 'lucide-react'
import { Link } from 'react-router-dom'
import { selectBurn, selectDeployments } from '../data/marketplace'
import { fetchGpuDeployments, fetchWalletBalance } from '../data/serviceClients'
import { useAsyncResource, useRefreshWhenVisible } from '../data/useAsyncResource'
import { useCustomerWorkspace } from '../data/WorkspaceContext'
import {
  formatCurrency,
  formatInteger,
  selectLedger,
  toFiniteNumber,
} from '../data/selectors'
import { getSection, sectionHref } from '../navigation'
import { Card } from './primitives'
import { EmptyState, LoadingBlock } from './states'

/**
 * GPU usage detail for Overview (and the legacy Usage page).
 */
export function UsageAnalyticsSection({ id }: { id?: string }) {
  const { state, workspace } = useCustomerWorkspace()
  const gpuDeployments = useAsyncResource(fetchGpuDeployments, { cacheKey: 'gpu-deployments' })
  const wallet = useAsyncResource(fetchWalletBalance, { cacheKey: 'wallet' })
  useRefreshWhenVisible(gpuDeployments.refresh)
  useRefreshWhenVisible(wallet.refresh)

  const deployments = useMemo(() => {
    const live = gpuDeployments.state.data ?? []
    if (live.length > 0) {
      return live.map((d) => ({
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
    }
    return workspace ? selectDeployments(workspace) : []
  }, [gpuDeployments.state.data, workspace])
  const running = useMemo(
    () => deployments.filter((d) => (d.recordedStatus ?? '').toLowerCase() === 'running'),
    [deployments],
  )
  const ledger = useMemo(() => (workspace ? selectLedger(workspace) : []), [workspace])
  const walletBalance = useMemo(() => {
    const liveWallet = wallet.state.status !== 'error' ? wallet.state.data : null
    if (liveWallet) {
      const available = toFiniteNumber(liveWallet.availableBalance ?? liveWallet.balance)
      if (available !== null) {
        return { balance: available, currency: (liveWallet.currency || 'INR').toUpperCase() }
      }
    }
    const account = workspace?.wallet_accounts?.[0]
    const balance = toFiniteNumber(account?.balance)
    const currency = (account?.currency ?? '').trim().toUpperCase() || null
    if (balance === null || !currency) return null
    return { balance, currency }
  }, [wallet.state.status, wallet.state.data, workspace])
  const currency =
    walletBalance?.currency ?? ledger.find((e) => e.currency)?.currency ?? null
  const burn = currency ? selectBurn(deployments, currency) : { perHour: null, unpriced: running.length }
  const hoursLeft =
    walletBalance && burn.perHour && burn.perHour > 0 ? walletBalance.balance / burn.perHour : null

  const gpuBreakdown = useMemo(() => {
    const counts = new Map<string, { gpu: string; total: number; running: number }>()
    for (const d of deployments) {
      const gpu = d.gpu?.trim() || 'Unknown GPU'
      const row = counts.get(gpu) ?? { gpu, total: 0, running: 0 }
      row.total += 1
      if ((d.recordedStatus ?? '').toLowerCase() === 'running') row.running += 1
      counts.set(gpu, row)
    }
    return [...counts.values()].sort((a, b) => b.running - a.running || b.total - a.total || a.gpu.localeCompare(b.gpu))
  }, [deployments])

  if (state.status === 'loading' && !workspace) {
    return (
      <div id={id} className="cx-analytics-page">
        <Card>
          <LoadingBlock lines={4} label="Loading GPU usage & analytics…" />
        </Card>
      </div>
    )
  }

  return (
    <div id={id} className="cx-analytics-page">
      <div className="cx-section-toolbar cx-analytics-toolbar">
        <div>
          <h2>Usage & Analytics</h2>
          <p>Burn rate, wallet runway, and GPUs by type. Manage individual instances on Deployments.</p>
        </div>
        <Link className="cx-kpi__link" to={sectionHref(getSection('deployments'))}>
          Open deployments →
        </Link>
      </div>

      <div className="cx-analytics-grid--2" aria-label="GPU burn and runway">
        <Card className="cx-analytics-metric">
          <div className="cx-analytics-metric__top">
            <span className="cx-analytics-metric__label">Current burn</span>
            <span className="cx-analytics-icon-box" aria-hidden="true">
              <Server size={18} />
            </span>
          </div>
          <strong className="cx-analytics-metric__val">
            {burn.perHour !== null && currency ? `${formatCurrency(burn.perHour, currency)}/hr` : '—'}
          </strong>
          <span className="cx-analytics-metric__sub cx-analytics-metric__sub--muted">
            {running.length === 0
              ? 'No GPUs running'
              : burn.perHour === null
                ? 'Hourly rate not recorded'
                : burn.unpriced
                  ? `${burn.unpriced} running without a rate`
                  : `${formatInteger(running.length)} running · recorded rates`}
          </span>
        </Card>

        <Card className="cx-analytics-metric">
          <div className="cx-analytics-metric__top">
            <span className="cx-analytics-metric__label">Wallet time left</span>
            <span className="cx-analytics-icon-box" aria-hidden="true">
              <Timer size={18} />
            </span>
          </div>
          <strong className="cx-analytics-metric__val">
            {hoursLeft !== null ? `${hoursLeft.toFixed(1)} hrs` : '—'}
          </strong>
          <span className="cx-analytics-metric__sub cx-analytics-metric__sub--muted">
            {walletBalance && burn.perHour !== null && currency
              ? `${formatCurrency(walletBalance.balance, currency)} at ${formatCurrency(burn.perHour, currency)}/hr`
              : walletBalance && currency
                ? `${formatCurrency(walletBalance.balance, currency)} · burn unknown`
                : 'Wallet or burn not available'}
          </span>
        </Card>
      </div>

      <Card className="cx-analytics-panel" aria-labelledby="cx-gpu-breakdown-title">
        <div className="cx-analytics-panel__head">
          <h3 id="cx-gpu-breakdown-title">GPUs by type</h3>
          <span className="cx-analytics-panel__badge">
            {formatInteger(deployments.length)} deployment{deployments.length === 1 ? '' : 's'}
          </span>
        </div>
        {gpuBreakdown.length === 0 ? (
          <EmptyState
            compact
            icon={<Server size={22} />}
            title="No GPU deployments yet"
            body="Launch a GPU from Deployments. Counts by GPU model appear here."
          />
        ) : (
          gpuBreakdown.map((row) => {
            const pct = deployments.length ? Math.round((row.total / deployments.length) * 100) : 0
            return (
              <div className="cx-analytics-progress-row" key={row.gpu}>
                <div className="cx-analytics-progress-row__top">
                  <span>
                    {row.gpu}
                    {row.running > 0 ? ` · ${formatInteger(row.running)} running` : ''}
                  </span>
                  <strong>
                    {formatInteger(row.total)} · {pct}%
                  </strong>
                </div>
                <div className="cx-analytics-progress">
                  <span className="cx-analytics-progress__bar" style={{ width: `${pct}%` }} />
                </div>
              </div>
            )
          })
        )}
      </Card>
    </div>
  )
}
