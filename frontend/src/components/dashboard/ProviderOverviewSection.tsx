import { useCallback, useEffect, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import {
  Activity,
  AlertCircle,
  Bot,
  Building2,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleDollarSign,
  Clock,
  Cpu,
  Eye,
  FileEdit,
  Loader2,
  Mail,
  MapPin,
  Plus,
  RefreshCw,
  Search,
  Send,
  Server,
  ShieldCheck,
  Trash2,
  Wallet,
  Wrench,
  X,
  XCircle,
} from 'lucide-react'
import {
  LlmProvidersDashboard,
  useLlmProviderOverview,
} from './LlmProviderOverviewWorkspace'
import {
  approveProvider,
  deleteProvider,
  extractProviderGpuInfrastructure,
  formatCompactGpuSummary,
  formatOnboardingStatusLabel,
  formatOperationalStatusLabel,
  getProvider,
  listProviders,
  markProviderUnderReview,
  rejectProvider,
  setProviderOperationalStatus,
  submitProvider,
  type OnboardingStatus,
  type SettableOperationalStatus,
  type ProviderProfile,
  type ProviderStatusCounts,
} from '../../lib/providerOnboardingService'
import {
  ACTIVE_PROVIDER_DRAFT_ID_KEY,
  PROVIDER_DRAFT_BACKUP_KEY,
} from './ProviderOnboardingForm'
import { fetchGpuProviders, type GpuProviderStatus } from '../../features/customer/data/serviceClients'

type IntegrationTone = 'ok' | 'warn' | 'error' | 'muted'
const INTEGRATION_TONE_COLOR: Record<IntegrationTone, string | undefined> = {
  ok: 'var(--brand-hi)',
  warn: 'var(--amber)',
  error: 'var(--red)',
  muted: undefined,
}

const PROVIDER_PROBLEM_TEXT: Record<string, string> = {
  missing_credentials: 'credentials missing',
  disabled: 'disabled',
  unavailable: 'unreachable',
  initialization_failed: 'failed to load',
}

/**
 * Card-level Integration State from /api/v1/gpu/providers.
 * Distinguishes configuration status (`enabled` + `configured`, shown as "Configured") from
 * verified live health/connectivity (`connected` / `healthy`, shown as "Healthy").
 */
export function summarizeGpuIntegrations(providers: GpuProviderStatus[]): {
  label: string
  detail: string
  tone: IntegrationTone
} {
  const enabledReal = providers.filter((p) => p.enabled && !p.is_mock)
  const healthy = enabledReal.filter((p) => p.configured && (p.status === 'healthy' || p.status === 'connected'))
  const configuredOnly = enabledReal.filter((p) => p.configured && p.status === 'enabled')
  const ready = [...healthy, ...configuredOnly]
  const problems = enabledReal.filter((p) => !ready.includes(p))
  const totalText = `${enabledReal.length} provider${enabledReal.length === 1 ? '' : 's'}`

  if (enabledReal.length > 0 && problems.length === 0) {
    if (healthy.length === enabledReal.length) {
      return {
        label: 'Healthy',
        detail: `${healthy.length} of ${totalText} healthy`,
        tone: 'ok',
      }
    }
    return {
      label: 'Configured',
      detail: `${ready.length} of ${totalText} configured (health not probed)`,
      tone: 'warn',
    }
  }
  if (problems.length > 0) {
    const first = problems[0]
    const why = PROVIDER_PROBLEM_TEXT[first.status] ?? (first.configured ? first.status : 'credentials missing')
    const readyLabel = healthy.length === ready.length && ready.length > 0 ? 'healthy' : 'configured'
    return {
      label: 'Degraded',
      detail: `${ready.length} of ${totalText} ${readyLabel} · ${first.display_name || first.provider_id}: ${why}`,
      tone: ready.length > 0 ? 'warn' : 'error',
    }
  }
  if (providers.some((p) => p.enabled && p.is_mock)) {
    return { label: 'Mock Only', detail: 'No real GPU provider configured', tone: 'warn' }
  }
  return { label: 'Not Configured', detail: 'No GPU provider adapter enabled', tone: 'muted' }
}

interface ListingSummary {
  id: string
  name: string
  vram: string
  region: string
  quantity: number
  price: number
  currency?: string
  status: string
  providerId?: string | null
  providerName?: string | null
  /** From gpu_listings + provider eligibility: customers can currently rent this listing. */
  customerVisible?: boolean
}

interface ProviderOverviewSectionProps {
  listings: ListingSummary[]
  /** Load state of `listings`; cards show placeholders until 'ready'. */
  listingsStatus?: 'loading' | 'ready' | 'error'
  /** Error message returned when `listingsStatus === 'error'`. */
  listingsError?: string | null
  /** Retries fetching GPU listings from `/api/admin/data/gpu-listings`. */
  onRetryListings?: () => void
  money: (value: number | null | undefined) => string
  flash: (title: string, detail?: string) => void
  isSuperAdmin: boolean
}

const PAGE_SIZE = 10
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

const EMPTY_COUNTS: ProviderStatusCounts = {
  total: 0,
  draft: 0,
  submitted: 0,
  under_review: 0,
  approved: 0,
  rejected: 0,
}

const FILTER_OPTIONS: Array<{ value: OnboardingStatus | 'all'; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'draft', label: 'Draft' },
  { value: 'submitted', label: 'Submitted' },
  { value: 'under_review', label: 'Under Review' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Rejected' },
]

function OnboardingStatusBadge({ status }: { status: OnboardingStatus }) {
  const norm = status.replace(/_/g, '-')
  return <span className={`mw-status mw-status--${norm}`}>{formatOnboardingStatusLabel(status)}</span>
}

function OperationalStatusBadge({ status }: { status: ProviderProfile['status'] }) {
  const norm = status.replace(/_/g, '-')
  return <span className={`mw-status mw-status--${norm}`}>{formatOperationalStatusLabel(status)}</span>
}

function getProviderInitials(name: string): string {
  const clean = name.trim()
  if (!clean) return 'DP'
  const words = clean.split(/\s+/).filter(Boolean)
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase()
  return `${words[0][0] || ''}${words[1][0] || ''}`.toUpperCase()
}

function formatDateTime(iso: string | null): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })
}

function formatRegions(provider: ProviderProfile): string {
  return provider.operating_regions && provider.operating_regions.length > 0
    ? provider.operating_regions.join(', ')
    : (provider.region || '—')
}

function hasCompleteMandatoryInfo(provider: ProviderProfile): boolean {
  const company = (provider.company_name || provider.name || '').trim()
  const contact = (provider.contact_name || '').trim()
  const email = (provider.business_email || '').trim()
  const regions =
    provider.operating_regions && provider.operating_regions.length > 0
      ? provider.operating_regions
      : (provider.region ? [provider.region] : [])
  const mechanism = (provider.integration_mechanism || '').trim()

  return Boolean(
    company.length >= 2 &&
    contact.length >= 2 &&
    EMAIL_RE.test(email) &&
    regions.length > 0 &&
    mechanism.length > 0,
  )
}

function formatIntegrationSummary(provider: ProviderProfile): string {
  const mech = provider.integration_mechanism || '—'
  const metaKeys = provider.integration_metadata ? Object.keys(provider.integration_metadata) : []
  if (metaKeys.length === 0) return mech
  return `${mech} (${metaKeys.length} metadata field${metaKeys.length === 1 ? '' : 's'})`
}

export default function ProviderOverviewSection({
  listings,
  listingsStatus = 'ready',
  listingsError = null,
  onRetryListings,
  money,
  flash,
  isSuperAdmin,
}: ProviderOverviewSectionProps) {
  const navigate = useNavigate()
  const [providers, setProviders] = useState<ProviderProfile[]>([])
  const [counts, setCounts] = useState<ProviderStatusCounts>(EMPTY_COUNTS)
  const [totalFiltered, setTotalFiltered] = useState(0)
  const [pageOffset, setPageOffset] = useState(0)
  const [statusFilter, setStatusFilter] = useState<OnboardingStatus | 'all'>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [isLoading, setIsLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionBusyId, setActionBusyId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [actionSuccess, setActionSuccess] = useState<string | null>(null)

  const [selectedProvider, setSelectedProvider] = useState<ProviderProfile | null>(null)
  const [approveTarget, setApproveTarget] = useState<ProviderProfile | null>(null)
  const [approveModalError, setApproveModalError] = useState<string | null>(null)
  const [rejectTarget, setRejectTarget] = useState<ProviderProfile | null>(null)
  const [rejectionReason, setRejectionReason] = useState('')
  const [rejectModalError, setRejectModalError] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<ProviderProfile | null>(null)
  const [deleteModalError, setDeleteModalError] = useState<string | null>(null)

  const fetchProviders = useCallback(
    async (signal?: AbortSignal) => {
      setIsLoading(true)
      setLoadError(null)
      try {
        const res = await listProviders({
          onboarding_status: statusFilter,
          search: searchQuery,
          limit: PAGE_SIZE,
          offset: pageOffset,
          signal,
        })
        if (signal?.aborted) return
        setProviders(res.providers || [])
        setCounts(res.counts || EMPTY_COUNTS)
        setTotalFiltered(typeof res.total === 'number' ? res.total : (res.providers?.length || 0))
      } catch (err) {
        if (signal?.aborted) return
        const msg = err instanceof Error ? err.message : 'Failed to load provider applications.'
        setLoadError(msg)
      } finally {
        if (!signal?.aborted) setIsLoading(false)
      }
    },
    [pageOffset, statusFilter, searchQuery],
  )

  useEffect(() => {
    const controller = new AbortController()
    void fetchProviders(controller.signal)
    return () => controller.abort()
  }, [fetchProviders])

  const closePrimaryModal = useCallback(() => {
    if (actionBusyId) return
    setSelectedProvider(null)
  }, [actionBusyId])

  const handleBackdropClose = useCallback(() => {
    if (actionBusyId) return
    closePrimaryModal()
  }, [actionBusyId, closePrimaryModal])

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (deleteTarget && !actionBusyId) {
        setDeleteTarget(null)
      } else if (rejectTarget && !actionBusyId) {
        setRejectTarget(null)
      } else if (approveTarget && !actionBusyId) {
        setApproveTarget(null)
      } else if (selectedProvider) {
        handleBackdropClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [actionBusyId, approveTarget, deleteTarget, handleBackdropClose, rejectTarget, selectedProvider])

  const openDetailsModal = async (provider: ProviderProfile) => {
    setActionError(null)
    setSelectedProvider(provider)
    try {
      const fresh = await getProvider(provider.id)
      setSelectedProvider((prev) => (prev?.id === fresh.id ? fresh : prev))
    } catch {
      // Keep list row snapshot if refresh fails silently
    }
  }

  const handleFilterChange = (nextFilter: OnboardingStatus | 'all') => {
    setPageOffset(0)
    setStatusFilter(nextFilter)
  }

  const handleSearchChange = (value: string) => {
    setPageOffset(0)
    setSearchQuery(value)
  }

  const handleSubmitApplication = async (provider: ProviderProfile) => {
    if (actionBusyId) return
    setActionBusyId(provider.id)
    setActionError(null)
    setActionSuccess(null)
    try {
      const updated = await submitProvider(provider.id)
      const msg = `${updated.company_name || updated.name} submitted for Super Admin review.`
      setActionSuccess(msg)
      flash('Application submitted', msg)
      await fetchProviders()
      setSelectedProvider((prev) => (prev?.id === updated.id ? updated : prev))
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to submit application.'
      setActionError(msg)
      flash('Submission failed', msg)
    } finally {
      setActionBusyId(null)
    }
  }

  const handleOperationalStatusChange = async (provider: ProviderProfile, next: SettableOperationalStatus) => {
    if (actionBusyId) return
    setActionBusyId(provider.id)
    setActionError(null)
    setActionSuccess(null)
    try {
      const updated = await setProviderOperationalStatus(provider.id, next)
      const msg = `${updated.company_name || updated.name} is now "${formatOperationalStatusLabel(updated.status)}".`
      setActionSuccess(msg)
      flash('Operational status updated', msg)
      await fetchProviders()
      setSelectedProvider((prev) => (prev?.id === updated.id ? updated : prev))
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update operational status.'
      setActionError(msg)
      flash('Status update failed', msg)
    } finally {
      setActionBusyId(null)
    }
  }

  const handleStartReview = async (provider: ProviderProfile) => {
    if (actionBusyId) return
    setActionBusyId(provider.id)
    setActionError(null)
    try {
      const updated = await markProviderUnderReview(provider.id)
      flash('Review started', `${updated.company_name || updated.name} is now under review.`)
      await fetchProviders()
      setSelectedProvider((prev) => (prev?.id === updated.id ? updated : prev))
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to move application to under review.'
      setActionError(msg)
      flash('Review update failed', msg)
    } finally {
      setActionBusyId(null)
    }
  }

  const handleApproveConfirm = async () => {
    if (!approveTarget || actionBusyId) return
    setActionBusyId(approveTarget.id)
    setApproveModalError(null)
    setActionError(null)
    setActionSuccess(null)
    try {
      const updated = await approveProvider(approveTarget.id)
      const detailMsg = `${updated.company_name || updated.name} onboarding approved. Operational status remains "${formatOperationalStatusLabel(updated.status)}".`
      setActionSuccess(detailMsg)
      flash('Provider approved', detailMsg)
      setApproveTarget(null)
      await fetchProviders()
      setSelectedProvider((prev) => (prev?.id === updated.id ? updated : prev))
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to approve provider.'
      setApproveModalError(msg)
      flash('Approval failed', msg)
    } finally {
      setActionBusyId(null)
    }
  }

  const handleRejectConfirm = async () => {
    if (!rejectTarget || actionBusyId) return
    const trimmedReason = rejectionReason.trim()
    if (trimmedReason.length < 3) {
      setRejectModalError('Please provide a clear rejection reason (at least 3 characters).')
      return
    }
    setActionBusyId(rejectTarget.id)
    setRejectModalError(null)
    setActionError(null)
    setActionSuccess(null)
    try {
      const updated = await rejectProvider(rejectTarget.id, trimmedReason)
      const msg = `${updated.company_name || updated.name} application was rejected.`
      setActionSuccess(msg)
      flash('Provider rejected', msg)
      setRejectTarget(null)
      setRejectionReason('')
      await fetchProviders()
      setSelectedProvider((prev) => (prev?.id === updated.id ? updated : prev))
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to reject provider.'
      setRejectModalError(msg)
    } finally {
      setActionBusyId(null)
    }
  }

  const handleDeleteConfirm = async () => {
    if (!deleteTarget || actionBusyId) return
    setActionBusyId(deleteTarget.id)
    setDeleteModalError(null)
    setActionError(null)
    setActionSuccess(null)
    try {
      const res = await deleteProvider(deleteTarget.id)
      try {
        if (localStorage.getItem(ACTIVE_PROVIDER_DRAFT_ID_KEY) === deleteTarget.id) {
          localStorage.removeItem(ACTIVE_PROVIDER_DRAFT_ID_KEY)
          localStorage.removeItem(PROVIDER_DRAFT_BACKUP_KEY)
        }
      } catch {
        /* ignore storage errors */
      }
      const title = res.action === 'archived' ? 'Provider archived' : 'Provider deleted'
      setActionSuccess(res.message)
      flash(title, res.message)
      if (selectedProvider?.id === deleteTarget.id) {
        setSelectedProvider(null)
      }
      setDeleteTarget(null)
      await fetchProviders()
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete provider.'
      setDeleteModalError(msg)
      flash('Delete failed', msg)
    } finally {
      setActionBusyId(null)
    }
  }

  const currentPage = Math.floor(pageOffset / PAGE_SIZE) + 1
  const totalPages = Math.max(1, Math.ceil(totalFiltered / PAGE_SIZE))
  const rangeStart = totalFiltered === 0 ? 0 : pageOffset + 1
  const rangeEnd = Math.min(pageOffset + providers.length, totalFiltered)

  const [searchParams, setSearchParams] = useSearchParams()
  const rawSection = (searchParams.get('tab') || searchParams.get('section') || '').trim().toLowerCase()
  const activeSection: 'gpu' | 'llm' = rawSection === 'llm' ? 'llm' : 'gpu'

  const handleSectionSwitch = (nextSection: 'gpu' | 'llm') => {
    const next = new URLSearchParams(searchParams)
    next.delete('section')
    if (nextSection === 'gpu') next.delete('tab')
    else next.set('tab', 'llm')
    setSearchParams(next, { replace: true })
  }

  const llmOverview = useLlmProviderOverview({ enabled: activeSection === 'llm' })

  const [gpuProviderState, setGpuProviderState] = useState<
    { status: 'loading' } | { status: 'ready'; providers: GpuProviderStatus[] } | { status: 'error'; message: string }
  >({ status: 'loading' })

  useEffect(() => {
    const controller = new AbortController()
    fetchGpuProviders(controller.signal)
      .then((providers) => {
        if (!controller.signal.aborted) setGpuProviderState({ status: 'ready', providers })
      })
      .catch((err) => {
        if (controller.signal.aborted) return
        setGpuProviderState({
          status: 'error',
          message: err instanceof Error && err.message ? err.message : 'Could not load provider status',
        })
      })
    return () => controller.abort()
  }, [])

  const integration =
    gpuProviderState.status === 'loading'
      ? { label: 'Checking…', detail: 'Loading GPU provider status', tone: 'muted' as const }
      : gpuProviderState.status === 'error'
        ? { label: 'Status Unavailable', detail: gpuProviderState.message, tone: 'error' as const }
        : summarizeGpuIntegrations(gpuProviderState.providers)
  const listingsReady = listingsStatus === 'ready'
  const totalListingsGpus = listings.reduce((sum, l) => sum + l.quantity, 0)
  // "Available" means rentable by customers right now: status available AND an eligible provider.
  const availableListings = listings.filter((l) => l.customerVisible ?? l.status === 'Available')
  const availableListingsGpus = availableListings.reduce((sum, l) => sum + l.quantity, 0)
  // Theoretical estimate only: quantity × hourly list price × 8 hours/day × 30 days.
  // Keep currencies strictly separated so non-INR prices are never summed into INR totals.
  let monthlyGrossInr = 0
  const otherCurrencyMap = new Map<string, number>()
  for (const l of availableListings) {
    const code = (l.currency || 'INR').trim().toUpperCase()
    const amount = l.quantity * l.price * 8 * 30
    if (code === 'INR') {
      monthlyGrossInr += amount
    } else {
      otherCurrencyMap.set(code, (otherCurrencyMap.get(code) ?? 0) + amount)
    }
  }
  const otherCurrencyTotals = [...otherCurrencyMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  const listingsPlaceholder = listingsStatus === 'error' ? 'Listings unavailable' : 'Loading listings…'
  const listingsErrorTitle = listingsStatus === 'error' && listingsError ? listingsError : undefined
  const summaryShownCount = Math.min(3, listings.length)

  return (
    <>
      <div className="mw-provider-tab-bar">
        <div className="dash-console-tabs mw-provider-tabs" role="tablist" aria-label="Provider Categories">
          <button
            type="button"
            role="tab"
            aria-selected={activeSection === 'gpu'}
            className={`dash-console-tab ${activeSection === 'gpu' ? 'is-active' : ''}`}
            onClick={() => handleSectionSwitch('gpu')}
          >
            <Cpu size={15} />
            <span>GPU Providers</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSection === 'llm'}
            className={`dash-console-tab ${activeSection === 'llm' ? 'is-active' : ''}`}
            onClick={() => handleSectionSwitch('llm')}
          >
            <Bot size={15} />
            <span>LLM Providers</span>
          </button>
        </div>
      </div>

      {activeSection === 'llm' ? (
        <LlmProvidersDashboard
          model={llmOverview.model}
          timeRange={llmOverview.timeRange}
          onTimeRangeChange={llmOverview.setTimeRange}
          loading={llmOverview.loading}
          runningCheck={llmOverview.runningCheck}
          actionFeedback={llmOverview.actionFeedback}
          onRefresh={llmOverview.refresh}
          onRunHealthCheck={() => void llmOverview.triggerHealthCheck()}
        />
      ) : (
        <div className="mw-provider-tab-panel" role="tabpanel" aria-label="GPU Providers Dashboard">
          <div className="mw-toolbar">
            <div>
              <h2>GPU Provider Workspace</h2>
              <p>Manage hardware supply, monitor workload allocations, and review earnings across Indian clusters.</p>
            </div>
            {isSuperAdmin && (
              <Link
                className="dash-btn-primary mw-primary"
                to="/dashboard/provider/onboarding"
                style={{ padding: '10px 18px', fontSize: '0.86rem', display: 'inline-flex', alignItems: 'center', gap: 8 }}
              >
                <Plus size={16} />
                <span>Onboard Datacenter</span>
              </Link>
            )}
          </div>

          <div className="mw-stat-grid">
            <div className="mw-metric">
              <div className="mw-metric-top">
                <span>GPU Listings</span>
                <span className="mw-icon-box"><Cpu /></span>
              </div>
              <strong>{listingsReady ? listings.length : '—'}</strong>
              <small title={listingsErrorTitle}>
                {listingsReady
                  ? listings.length === 0
                    ? 'No GPU listings yet'
                    : `${listings.length} listing${listings.length === 1 ? '' : 's'} · ${totalListingsGpus} total GPUs`
                  : listingsPlaceholder}
              </small>
            </div>
            <div className="mw-metric">
              <div className="mw-metric-top">
                <span>Available GPUs</span>
                <span className="mw-icon-box"><Server /></span>
              </div>
              <strong>{listingsReady ? availableListingsGpus : '—'}</strong>
              <small title={listingsErrorTitle}>
                {listingsReady
                  ? listings.length === 0
                    ? 'Add a listing to publish capacity'
                    : 'Rentable in customer catalogue'
                  : listingsPlaceholder}
              </small>
            </div>
            <div className="mw-metric">
              <div className="mw-metric-top">
                <span>Monthly Gross (Est.)</span>
                <span className="mw-icon-box"><CircleDollarSign /></span>
              </div>
              <strong>{listingsReady ? money(monthlyGrossInr) : '—'}</strong>
              <small title={listingsErrorTitle}>
                {listingsReady
                  ? 'Theoretical estimate: qty × hourly list price × 8 hrs/day × 30 days (not actual revenue)'
                  : listingsPlaceholder}
              </small>
              {listingsReady && otherCurrencyTotals.length > 0 && (
                <small style={{ display: 'block', marginTop: 4, color: 'var(--ink-3)' }}>
                  Excluded non-INR:{' '}
                  {otherCurrencyTotals
                    .map(([code, amount]) => `${code} ${amount.toLocaleString('en-US')}`)
                    .join(' · ')}
                </small>
              )}
            </div>
            <div className="mw-metric">
              <div className="mw-metric-top">
                <span>Integration State</span>
                <span className="mw-icon-box"><ShieldCheck /></span>
              </div>
              <strong aria-live="polite">{integration.label}</strong>
              <small style={{ color: INTEGRATION_TONE_COLOR[integration.tone] }}>{integration.detail}</small>
            </div>
          </div>

      <div className="mw-toolbar mw-provider-page-header" style={{ marginTop: 8 }}>
        <div>
          <div className="mw-provider-title-row">
            <h2>Datacenter Providers</h2>
            <span className="mw-provider-total-pill" aria-label="Total provider count">
              {counts.total} Total
            </span>
          </div>
          <p>Manage datacenter infrastructure partners, review onboarding applications and control provider access.</p>
        </div>
        <div className="mw-provider-header-actions">
          <div className="mw-search mw-provider-header-search">
            <Search size={15} />
            <input
              aria-label="Search providers"
              placeholder="Search company, email, region..."
              value={searchQuery}
              onChange={(e) => handleSearchChange(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="mw-secondary"
            onClick={() => void fetchProviders()}
            disabled={isLoading}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
          >
            <RefreshCw size={15} />
            Refresh
          </button>
        </div>
      </div>

      <div className="mw-panel" style={{ marginBottom: 16 }}>
        <div className="mw-provider-filter-row mw-provider-filter-row--top" role="tablist" aria-label="Filter providers by onboarding status">
          {FILTER_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              className={`mw-filter-pill ${statusFilter === opt.value ? 'is-active' : ''}`}
              onClick={() => handleFilterChange(opt.value)}
            >
              {opt.label}
              {opt.value === 'all' ? ` (${counts.total})` : ` (${counts[opt.value]})`}
            </button>
          ))}
        </div>

        {actionError && (
          <div role="alert" className="dash-pwd-alert dash-pwd-alert--error" style={{ margin: '0 18px 12px' }}>
            <AlertCircle size={17} />
            <span>{actionError}</span>
          </div>
        )}

        {actionSuccess && (
          <div role="status" className="dash-pwd-alert dash-pwd-alert--success" style={{ margin: '0 18px 12px' }}>
            <Check size={17} />
            <span>{actionSuccess}</span>
          </div>
        )}

        {isLoading ? (
          <div className="mw-info-box" role="status" style={{ margin: '0 18px 18px' }}>
            <Loader2 size={18} className="spin" />
            <span>Loading provider records from database...</span>
          </div>
        ) : loadError ? (
          <div role="alert" className="dash-pwd-alert dash-pwd-alert--error" style={{ margin: '0 18px 18px' }}>
            <AlertCircle size={18} />
            <span>{loadError}</span>
            <button type="button" className="mw-secondary" onClick={() => void fetchProviders()} style={{ marginLeft: 'auto' }}>
              Retry
            </button>
          </div>
        ) : providers.length === 0 ? (
          <div className="mw-empty">
            <span className="mw-icon-box"><Building2 size={20} /></span>
            <h3>No matching datacenter providers</h3>
            <p>
              {searchQuery || statusFilter !== 'all'
                ? 'Try clearing your search term or switching the onboarding status filter.'
                : 'No provider onboarding records exist yet.'}
            </p>
            {isSuperAdmin && !searchQuery && statusFilter === 'all' && (
              <Link className="dash-btn-primary mw-primary" to="/dashboard/provider/onboarding" style={{ padding: '9px 16px' }}>
                <Plus size={15} />
                <span>Onboard Datacenter</span>
              </Link>
            )}
          </div>
        ) : (
          <>
            <div className="mw-provider-directory" role="list" aria-label="Datacenter providers">
              <div className="mw-provider-dir-head" aria-hidden="true">
                <span>Company</span>
                <span>Business Email</span>
                <span>Operating Region</span>
                <span>Onboarding Status</span>
                <span style={{ textAlign: 'right' }}>Action</span>
              </div>
              {providers.map((p) => {
                const displayName = p.company_name || p.name || 'Unnamed Provider'
                const regionsDisplay = formatRegions(p)
                const gpuSummary = formatCompactGpuSummary(p)
                const isSelected = selectedProvider?.id === p.id

                return (
                  <div
                    key={p.id}
                    role="listitem"
                    className={`mw-provider-row ${isSelected ? 'is-selected' : ''}`}
                    tabIndex={0}
                    onClick={() => void openDetailsModal(p)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        void openDetailsModal(p)
                      }
                    }}
                  >
                    <div className="mw-provider-identity">
                      <span className="mw-provider-avatar" aria-hidden="true">
                        {getProviderInitials(displayName)}
                      </span>
                      <div className="mw-provider-identity-text">
                        <strong className="mw-provider-name">{displayName}</strong>
                        {gpuSummary && (
                          <small className="mw-provider-gpu-summary" title={`Declared GPUs: ${gpuSummary}`}>
                            {gpuSummary}
                          </small>
                        )}
                      </div>
                    </div>

                    <div className="mw-provider-cell" data-label="Business Email">
                      <Mail size={13} className="mw-provider-cell-icon" aria-hidden="true" />
                      <span className="mw-provider-truncate">{p.business_email || '—'}</span>
                    </div>

                    <div className="mw-provider-cell" data-label="Operating Region">
                      <MapPin size={13} className="mw-provider-cell-icon" aria-hidden="true" />
                      <span className="mw-provider-truncate">{regionsDisplay}</span>
                    </div>

                    <div className="mw-provider-cell mw-provider-cell--status" data-label="Onboarding Status">
                      <OnboardingStatusBadge status={p.onboarding_status} />
                    </div>

                    <div className="mw-provider-row-action">
                      <button
                        type="button"
                        className="mw-secondary mw-provider-view-btn"
                        title="View Details"
                        onClick={(e) => {
                          e.stopPropagation()
                          void openDetailsModal(p)
                        }}
                      >
                        <Eye size={14} />
                        <span>View Details</span>
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>

            <div className="mw-directory-pagination">
              <small>
                Showing {rangeStart}–{rangeEnd} of {totalFiltered} provider{totalFiltered === 1 ? '' : 's'}
              </small>
              <div className="mw-directory-page-controls">
                <button
                  type="button"
                  className="mw-secondary"
                  disabled={pageOffset === 0 || isLoading}
                  onClick={() => setPageOffset((prev) => Math.max(0, prev - PAGE_SIZE))}
                >
                  <ChevronLeft size={14} />
                  Previous
                </button>
                <span className="mw-directory-page-indicator">
                  Page {currentPage} of {totalPages}
                </span>
                <button
                  type="button"
                  className="mw-secondary"
                  disabled={pageOffset + PAGE_SIZE >= totalFiltered || isLoading}
                  onClick={() => setPageOffset((prev) => prev + PAGE_SIZE)}
                >
                  Next
                  <ChevronRight size={14} />
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      <div className="mw-two-col">
        <div className="mw-panel">
          <div className="mw-panel-head">
            <div>
              <h3>GPU Inventory Summary</h3>
              {listingsReady && listings.length > 0 && (
                <small className="mw-muted">
                  Showing {summaryShownCount} of {listings.length} listing{listings.length === 1 ? '' : 's'}
                </small>
              )}
            </div>
            <Link className="mw-link-btn" to="/dashboard/provider/listings">
              Manage listings →
            </Link>
          </div>
          {!listingsReady ? (
            <div
              className={listingsStatus === 'error' ? 'dash-pwd-alert dash-pwd-alert--error' : 'mw-info-box'}
              role={listingsStatus === 'error' ? 'alert' : 'status'}
              style={{ margin: '0 18px 18px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}
            >
              <span>
                {listingsStatus === 'error' && listingsError
                  ? `Listings unavailable: ${listingsError}`
                  : listingsPlaceholder}
              </span>
              {listingsStatus === 'error' && onRetryListings && (
                <button type="button" className="mw-secondary" onClick={onRetryListings}>
                  <RefreshCw size={13} />
                  <span>Retry</span>
                </button>
              )}
            </div>
          ) : listings.length === 0 ? (
            <div className="mw-info-box" style={{ margin: '0 18px 18px' }}>
              <span>No GPU listings yet.</span>
            </div>
          ) : listings.slice(0, 3).map((l) => {
            const ownerLabel = l.providerId ? (l.providerName || l.providerId) : 'Unassigned / Platform-owned'
            const currencyCode = (l.currency || 'INR').trim().toUpperCase()
            const rateLabel = currencyCode === 'INR' ? `${money(l.price)}/hr` : `${currencyCode} ${l.price}/hr`
            return (
            <div className="mw-list-row" key={l.id}>
              <span className="mw-icon-box"><Cpu size={18} /></span>
              <div className="mw-list-main">
                <strong>{l.name}</strong>
                <small>
                  {[l.vram, l.region].filter(Boolean).join(' · ')} ({l.quantity} units) · {ownerLabel}
                </small>
              </div>
              <div className="mw-list-end">
                <strong>{rateLabel}</strong>
                <span className={`mw-status mw-status--${l.status.toLowerCase().replace(/\s+/g, '-')}`}>{l.status}</span>
              </div>
            </div>
            )
          })}
        </div>

        <div className="mw-panel">
          <div className="mw-panel-head">
            <h3>Provider Operations</h3>
          </div>
          <div className="mw-shortcuts">
            <Link to="/dashboard/provider/listings" className="mw-shortcut">
              <span className="mw-icon-box"><Cpu /></span>
              <span><strong>GPU Inventory &amp; Listings</strong><small>Add, edit and price hardware capacity</small></span>
              <span className="mw-arrow">→</span>
            </Link>
            <Link to="/dashboard/provider/capacity" className="mw-shortcut">
              <span className="mw-icon-box"><Activity /></span>
              <span><strong>Capacity &amp; Maintenance</strong><small>Manage offline windows and health</small></span>
              <span className="mw-arrow">→</span>
            </Link>
            <Link to="/dashboard/provider/workloads" className="mw-shortcut">
              <span className="mw-icon-box"><Wrench /></span>
              <span><strong>Assigned Workloads</strong><small>Inspect tenant requests and streams</small></span>
              <span className="mw-arrow">→</span>
            </Link>
            <Link to="/dashboard/provider/earnings" className="mw-shortcut">
              <span className="mw-icon-box"><Wallet /></span>
              <span><strong>Earnings &amp; Payouts</strong><small>Review revenue and request payouts</small></span>
              <span className="mw-arrow">→</span>
            </Link>
          </div>
        </div>
      </div>
        </div>
      )}

      {/* Large Centered Provider Details Modal (also hosts integrated Edit transition) */}
      {selectedProvider && (() => {
        const displayName = selectedProvider.company_name || selectedProvider.name || 'Unnamed Provider'
        const isBusy = actionBusyId === selectedProvider.id
        const canEditOrSubmit =
          isSuperAdmin &&
          (selectedProvider.onboarding_status === 'draft' || selectedProvider.onboarding_status === 'rejected') &&
          !selectedProvider.archived_at
        const eligibleForSubmit = canEditOrSubmit && hasCompleteMandatoryInfo(selectedProvider)
        const canStartReview =
          isSuperAdmin &&
          selectedProvider.onboarding_status === 'submitted' &&
          !selectedProvider.archived_at
        const canManageOperations = isSuperAdmin && !selectedProvider.archived_at
        const canActivate = selectedProvider.onboarding_status === 'approved'
        const canReviewDecision =
          isSuperAdmin &&
          (selectedProvider.onboarding_status === 'submitted' || selectedProvider.onboarding_status === 'under_review') &&
          !selectedProvider.archived_at

        return (
          <div
            className="mw-modal-backdrop mw-provider-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="Provider Details"
            onClick={(e) => {
              if (e.target === e.currentTarget) handleBackdropClose()
            }}
          >
            <div className="mw-modal mw-provider-modal">
              <div className="mw-provider-modal-head">
                <div className="mw-provider-modal-identity">
                  <span className="mw-provider-avatar mw-provider-avatar--lg" aria-hidden="true">
                    {getProviderInitials(displayName)}
                  </span>
                  <div className="mw-provider-modal-titles">
                    <h3>{displayName}</h3>
                    <div className="mw-provider-modal-meta">
                      <span className="mw-key-cell">ID: {selectedProvider.id}</span>
                      <OnboardingStatusBadge status={selectedProvider.onboarding_status} />
                      <OperationalStatusBadge status={selectedProvider.status} />
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  className="mw-icon-btn"
                  aria-label="Close details"
                  disabled={isBusy}
                  onClick={closePrimaryModal}
                >
                  <X size={16} />
                </button>
              </div>

              <div className="mw-provider-modal-body">
                    {selectedProvider.rejection_reason && (
                      <div role="alert" className="dash-pwd-alert dash-pwd-alert--error">
                        <AlertCircle size={17} />
                        <span>
                          <strong>Rejection Reason:</strong> {selectedProvider.rejection_reason}
                        </span>
                      </div>
                    )}

                    {/* Section A – Company Information */}
                    <section className="mw-detail-section" aria-label="Company Information">
                      <h4>Company Information</h4>
                      <div className="mw-detail-grid">
                        <div className="mw-detail-item">
                          <small>Company / Organization Name</small>
                          <strong>{displayName}</strong>
                        </div>
                        <div className="mw-detail-item">
                          <small>Primary Infrastructure Contact</small>
                          <strong>{selectedProvider.contact_name || '—'}</strong>
                        </div>
                        <div className="mw-detail-item">
                          <small>Business Email</small>
                          <strong>{selectedProvider.business_email || '—'}</strong>
                        </div>
                        <div className="mw-detail-item">
                          <small>Operating Regions</small>
                          <strong>{formatRegions(selectedProvider)}</strong>
                        </div>
                        <div className="mw-detail-item mw-detail-item--full">
                          <small>Integration Mechanism</small>
                          <strong>{selectedProvider.integration_mechanism || '—'}</strong>
                        </div>
                      </div>
                    </section>

                    {/* GPU Infrastructure Section */}
                    {(() => {
                      const gpuInfra = extractProviderGpuInfrastructure(selectedProvider)
                      const predefinedModels = gpuInfra.models.filter((m) => m !== 'Other')
                      const customModels = gpuInfra.custom_models || []
                      const hasAnyModels = predefinedModels.length > 0 || customModels.length > 0
                      return (
                        <section className="mw-detail-section" aria-label="GPU Infrastructure">
                          <h4>GPU Infrastructure</h4>
                          <div className="mw-detail-grid">
                            <div className="mw-detail-item">
                              <small>GPU Manufacturer</small>
                              <strong>
                                {gpuInfra.manufacturer === 'Other' && gpuInfra.custom_manufacturer
                                  ? `Other (${gpuInfra.custom_manufacturer})`
                                  : (gpuInfra.manufacturer || 'Not specified')}
                              </strong>
                            </div>
                            {gpuInfra.manufacturer === 'Other' && gpuInfra.custom_manufacturer && (
                              <div className="mw-detail-item">
                                <small>Custom Manufacturer</small>
                                <strong>{gpuInfra.custom_manufacturer}</strong>
                              </div>
                            )}
                            {hasAnyModels ? (
                              <>
                                {predefinedModels.length > 0 && (
                                  <div className="mw-detail-item mw-detail-item--full">
                                    <small>Predefined GPU Models</small>
                                    <div className="mw-gpu-model-tags">
                                      {predefinedModels.map((model) => (
                                        <span key={model} className="mw-gpu-model-tag">
                                          {model}
                                        </span>
                                      ))}
                                    </div>
                                  </div>
                                )}
                                {customModels.length > 0 && (
                                  <div className="mw-detail-item mw-detail-item--full">
                                    <small>Custom GPU Models</small>
                                    <div className="mw-gpu-model-tags">
                                      {customModels.map((model) => (
                                        <span key={model} className="mw-gpu-model-tag mw-gpu-model-tag--custom">
                                          {model}
                                        </span>
                                      ))}
                                    </div>
                                  </div>
                                )}
                              </>
                            ) : (
                              <div className="mw-detail-item mw-detail-item--full">
                                <small>Declared GPU Models</small>
                                <strong>No GPU models declared</strong>
                              </div>
                            )}
                          </div>
                        </section>
                      )
                    })()}

                    {/* Section B – Onboarding Information */}
                    <section className="mw-detail-section" aria-label="Onboarding Information">
                      <h4>Onboarding Information</h4>
                      <div className="mw-detail-grid">
                        <div className="mw-detail-item">
                          <small>Onboarding Status</small>
                          <div><OnboardingStatusBadge status={selectedProvider.onboarding_status} /></div>
                        </div>
                        <div className="mw-detail-item">
                          <small>Created Date</small>
                          <strong>{formatDateTime(selectedProvider.created_at)}</strong>
                        </div>
                        {selectedProvider.submitted_at && (
                          <div className="mw-detail-item">
                            <small>Submitted Date</small>
                            <strong>{formatDateTime(selectedProvider.submitted_at)}</strong>
                          </div>
                        )}
                        {selectedProvider.reviewed_at && (
                          <div className="mw-detail-item">
                            <small>Reviewed Date</small>
                            <strong>{formatDateTime(selectedProvider.reviewed_at)}</strong>
                          </div>
                        )}
                        {(selectedProvider.reviewed_by_email || selectedProvider.reviewed_by) && (
                          <div className="mw-detail-item">
                            <small>Reviewed By</small>
                            <strong>{selectedProvider.reviewed_by_email || selectedProvider.reviewed_by}</strong>
                          </div>
                        )}
                        {selectedProvider.rejection_reason && (
                          <div className="mw-detail-item mw-detail-item--full">
                            <small>Rejection Reason</small>
                            <strong>{selectedProvider.rejection_reason}</strong>
                          </div>
                        )}
                      </div>
                    </section>

                    {/* Section C – Operational Information */}
                    <section className="mw-detail-section" aria-label="Operational Information">
                      <h4>Operational Information</h4>
                      <div className="mw-detail-grid">
                        <div className="mw-detail-item">
                          <small>Operational Status</small>
                          <div><OperationalStatusBadge status={selectedProvider.status} /></div>
                        </div>
                        {canManageOperations && (
                          <div className="mw-detail-item mw-detail-item--full">
                            <small>Operational Controls</small>
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                              <button
                                type="button"
                                className="mw-secondary"
                                disabled={isBusy || !canActivate || selectedProvider.status === 'active'}
                                title={canActivate ? 'Make this provider available to customers' : 'Only approved providers can be activated'}
                                onClick={() => void handleOperationalStatusChange(selectedProvider, 'active')}
                              >
                                <Check size={14} />
                                <span>Activate</span>
                              </button>
                              <button
                                type="button"
                                className="mw-secondary"
                                disabled={isBusy || selectedProvider.status === 'maintenance'}
                                title="Hide this provider from customers while under maintenance"
                                onClick={() => void handleOperationalStatusChange(selectedProvider, 'maintenance')}
                              >
                                <Wrench size={14} />
                                <span>Maintenance</span>
                              </button>
                              <button
                                type="button"
                                className="mw-secondary mw-btn-danger-outline"
                                disabled={isBusy || selectedProvider.status === 'inactive' || selectedProvider.status === 'suspended'}
                                title={selectedProvider.status === 'suspended' ? 'This provider is already suspended' : 'Hide this provider from customers'}
                                onClick={() => void handleOperationalStatusChange(selectedProvider, 'inactive')}
                              >
                                <XCircle size={14} />
                                <span>Deactivate</span>
                              </button>
                            </div>
                            {!canActivate && (
                              <small>Activation is available once onboarding is approved.</small>
                            )}
                          </div>
                        )}
                        <div className="mw-detail-item">
                          <small>Provider Region</small>
                          <strong>{selectedProvider.region || formatRegions(selectedProvider)}</strong>
                        </div>
                        <div className="mw-detail-item">
                          <small>Provider ID</small>
                          <strong className="mw-key-cell">{selectedProvider.id}</strong>
                        </div>
                        <div className="mw-detail-item">
                          <small>Integration Information</small>
                          <strong>{formatIntegrationSummary(selectedProvider)}</strong>
                        </div>
                      </div>
                    </section>
                  </div>

                  {/* Section D – Provider Actions */}
                  <div className="mw-provider-modal-foot">
                    <div className="mw-drawer-actions-left">
                      <button
                        type="button"
                        className="mw-secondary mw-btn-danger-outline"
                        title={isSuperAdmin ? 'Delete Provider' : 'Only Super Admin can delete providers'}
                        disabled={!isSuperAdmin || isBusy}
                        onClick={() => {
                          setDeleteTarget(selectedProvider)
                          setDeleteModalError(null)
                        }}
                      >
                        <Trash2 size={14} />
                        <span>Delete</span>
                      </button>
                    </div>

                    <div className="mw-drawer-actions-right">
                      {canEditOrSubmit && (
                        <>
                          <button
                            type="button"
                            className="mw-secondary"
                            disabled={!isSuperAdmin || isBusy}
                            title={isSuperAdmin ? 'Edit provider profile' : 'Only Super Admin can edit providers'}
                            onClick={() => {
                              const targetId = selectedProvider.id
                              closePrimaryModal()
                              navigate(`/dashboard/provider/onboarding?id=${encodeURIComponent(targetId)}`)
                            }}
                          >
                            <FileEdit size={14} />
                            <span>Edit</span>
                          </button>
                          <button
                            type="button"
                            className="mw-primary"
                            disabled={isBusy || !eligibleForSubmit}
                            title={
                              eligibleForSubmit
                                ? 'Submit application for Super Admin review'
                                : 'Complete all mandatory company, contact, email, region, and integration fields before submitting'
                            }
                            onClick={() => void handleSubmitApplication(selectedProvider)}
                          >
                            <Send size={14} />
                            <span>Submit for Review</span>
                          </button>
                        </>
                      )}
                      {canStartReview && (
                        <button
                          type="button"
                          className="mw-secondary"
                          disabled={isBusy}
                          onClick={() => void handleStartReview(selectedProvider)}
                        >
                          <Clock size={14} />
                          <span>Start Review</span>
                        </button>
                      )}
                      {canReviewDecision && (
                        <>
                          <button
                            type="button"
                            className="mw-secondary mw-btn-danger-outline"
                            disabled={isBusy}
                            onClick={() => {
                              setRejectTarget(selectedProvider)
                              setRejectionReason('')
                              setRejectModalError(null)
                            }}
                          >
                            <XCircle size={14} />
                            <span>Reject</span>
                          </button>
                          <button
                            type="button"
                            className="mw-primary"
                            disabled={isBusy}
                            onClick={() => {
                              setApproveTarget(selectedProvider)
                              setApproveModalError(null)
                            }}
                          >
                            <Check size={14} />
                            <span>Approve</span>
                          </button>
                        </>
                      )}
                      <button type="button" className="mw-secondary" onClick={closePrimaryModal}>
                        Close
                      </button>
                    </div>
                  </div>
            </div>
          </div>
        )
      })()}

      {/* Approve Confirmation Dialog */}
      {approveTarget && (
        <div
          className="mw-modal-backdrop mw-modal-backdrop--top"
          role="dialog"
          aria-modal="true"
          aria-label="Approve Provider Confirmation"
          onClick={(e) => {
            if (e.target === e.currentTarget && actionBusyId !== approveTarget.id) setApproveTarget(null)
          }}
        >
          <div className="mw-modal" style={{ maxWidth: 480, width: '92%' }}>
            <div className="mw-modal-head">
              <h3>Approve Provider: {approveTarget.company_name || approveTarget.name}</h3>
              <button
                type="button"
                className="mw-icon-btn"
                aria-label="Cancel approval"
                disabled={actionBusyId === approveTarget.id}
                onClick={() => setApproveTarget(null)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="mw-modal-body">
              <div className="mw-info-box">
                <ShieldCheck size={18} />
                <span>
                  Confirm onboarding approval for <strong>{approveTarget.company_name || approveTarget.name}</strong>. Onboarding status will become <strong>Approved</strong>, while its existing operational status (<strong>{formatOperationalStatusLabel(approveTarget.status)}</strong>) will be preserved unchanged.
                </span>
              </div>
              {approveModalError && (
                <div role="alert" className="dash-pwd-alert dash-pwd-alert--error">
                  <AlertCircle size={16} />
                  <span>{approveModalError}</span>
                </div>
              )}
            </div>
            <div className="mw-modal-foot">
              <button
                type="button"
                className="mw-secondary"
                disabled={actionBusyId === approveTarget.id}
                onClick={() => setApproveTarget(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="mw-primary"
                disabled={actionBusyId === approveTarget.id}
                onClick={() => void handleApproveConfirm()}
              >
                {actionBusyId === approveTarget.id ? 'Approving...' : 'Confirm Approval'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Reject Reason Modal */}
      {rejectTarget && (
        <div
          className="mw-modal-backdrop mw-modal-backdrop--top"
          role="dialog"
          aria-modal="true"
          aria-label="Reject Provider Application"
          onClick={(e) => {
            if (e.target === e.currentTarget && actionBusyId !== rejectTarget.id) setRejectTarget(null)
          }}
        >
          <div className="mw-modal" style={{ maxWidth: 480, width: '92%' }}>
            <div className="mw-modal-head">
              <h3>Reject Provider: {rejectTarget.company_name || rejectTarget.name}</h3>
              <button
                type="button"
                className="mw-icon-btn"
                aria-label="Cancel rejection"
                disabled={actionBusyId === rejectTarget.id}
                onClick={() => setRejectTarget(null)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="mw-form" style={{ padding: '16px 22px' }}>
              <label style={{ gridColumn: '1 / -1' }}>
                Rejection Reason (required)
                <textarea
                  rows={3}
                  required
                  value={rejectionReason}
                  onChange={(e) => setRejectionReason(e.target.value)}
                  placeholder="Explain what must be corrected before re-submission..."
                />
              </label>
              {rejectModalError && (
                <div role="alert" className="dash-pwd-alert dash-pwd-alert--error" style={{ gridColumn: '1 / -1' }}>
                  <AlertCircle size={16} />
                  <span>{rejectModalError}</span>
                </div>
              )}
            </div>
            <div className="mw-modal-foot">
              <button
                type="button"
                className="mw-secondary"
                disabled={actionBusyId === rejectTarget.id}
                onClick={() => setRejectTarget(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="mw-primary"
                disabled={actionBusyId === rejectTarget.id}
                onClick={() => void handleRejectConfirm()}
              >
                {actionBusyId === rejectTarget.id ? 'Rejecting...' : 'Confirm Rejection'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete / Safe Archival Confirmation Modal */}
      {deleteTarget && (() => {
        const targetName = deleteTarget.company_name || deleteTarget.name
        const isReviewLocked =
          deleteTarget.onboarding_status === 'submitted' ||
          deleteTarget.onboarding_status === 'under_review'
        const willArchive =
          deleteTarget.onboarding_status === 'approved' || deleteTarget.status === 'active'
        const isDeleting = actionBusyId === deleteTarget.id

        return (
          <div
            className="mw-modal-backdrop mw-modal-backdrop--top"
            role="dialog"
            aria-modal="true"
            aria-label="Delete Provider Confirmation"
            onClick={(e) => {
              if (e.target === e.currentTarget && !isDeleting) setDeleteTarget(null)
            }}
          >
            <div className="mw-modal" style={{ maxWidth: 500, width: '92%' }}>
              <div className="mw-modal-head">
                <h3>{willArchive ? 'Archive' : 'Delete'} Provider: {targetName}</h3>
                <button
                  type="button"
                  className="mw-icon-btn"
                  aria-label="Cancel deletion"
                  disabled={isDeleting}
                  onClick={() => setDeleteTarget(null)}
                >
                  <X size={16} />
                </button>
              </div>
              <div className="mw-modal-body">
                {isReviewLocked ? (
                  <div role="alert" className="dash-pwd-alert dash-pwd-alert--error">
                    <AlertCircle size={17} />
                    <span>
                      <strong>{targetName}</strong> is currently <strong>{formatOnboardingStatusLabel(deleteTarget.onboarding_status)}</strong> and cannot be deleted. Approve or reject the application first.
                    </span>
                  </div>
                ) : willArchive ? (
                  <div className="mw-info-box">
                    <ShieldCheck size={18} />
                    <span>
                      <strong>{targetName}</strong> is {deleteTarget.onboarding_status === 'approved' ? 'an approved provider' : 'currently active'}. To preserve GPU listings, rentals, wallet/billing records, and audit history, confirming will <strong>safely archive</strong> this provider and set its operational status to inactive instead of permanently deleting it.
                    </span>
                  </div>
                ) : (
                  <div className="mw-info-box">
                    <Trash2 size={18} />
                    <span>
                      Confirm deletion of <strong>{targetName}</strong> ({formatOnboardingStatusLabel(deleteTarget.onboarding_status)}). If this provider has no linked GPU listings, rentals, or financial history, it will be permanently deleted; otherwise it will be safely archived to preserve records.
                    </span>
                  </div>
                )}

                {deleteModalError && (
                  <div role="alert" className="dash-pwd-alert dash-pwd-alert--error">
                    <AlertCircle size={16} />
                    <span>{deleteModalError}</span>
                  </div>
                )}
              </div>
              <div className="mw-modal-foot">
                <button
                  type="button"
                  className="mw-secondary"
                  disabled={isDeleting}
                  onClick={() => setDeleteTarget(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="mw-primary"
                  disabled={!isSuperAdmin || isReviewLocked || isDeleting}
                  onClick={() => void handleDeleteConfirm()}
                >
                  {isDeleting
                    ? (willArchive ? 'Archiving...' : 'Deleting...')
                    : (willArchive ? 'Archive Provider' : 'Confirm Delete')}
                </button>
              </div>
            </div>
          </div>
        )
      })()}
    </>
  )
}
