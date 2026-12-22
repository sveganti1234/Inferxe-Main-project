import { useState, useEffect, useCallback, useRef } from 'react'
import { useSearchParams } from 'react-router-dom'
import {
  Search,
  RefreshCw,
  Database,
  Users,
  Radio,
  Clock,
  UserCheck,
  UserX,
  Eye,
  X,
  Copy,
  Check,
  ChevronLeft,
  ChevronRight,
  ShieldCheck,
  AlertCircle,
  Download,
} from 'lucide-react'
import { DashboardLayout } from '../../components/dashboard/DashboardLayout'
import { CustomerDetailsModal } from '../../components/dashboard/CustomerDetailsModal'
import { AccountStatusBadge } from '../../components/dashboard/AccountStatusBadge'
import { ACCOUNT_STATUSES, ACCOUNT_STATUS_LABELS, type StoredAccountStatus } from '../../lib/accountStatus'
import { Tilt } from '../../components/ui/Tilt'
import { Counter } from '../../components/ui/Counter'
import { usePageMeta } from '../../lib/hooks'
import {
  fetchCustomers,
  fetchCustomerSummary,
  exportCustomersCsv,
  syncCognitoCustomers,
  type CustomerRecord,
  type CustomerSummary,
  type ActivityStatus,
} from '../../lib/customerService'

export default function CustomerManagement() {
  usePageMeta('Customer Management · Inferxe Admin', 'Centralized customer database, live online presence tracking, and 5-day activity monitor.')

  const [customers, setCustomers] = useState<CustomerRecord[]>([])
  const [summary, setSummary] = useState<CustomerSummary>({ total: 0, online: 0, active: 0, inactive: 0 })
  const [loading, setLoading] = useState<boolean>(true)
  const [error, setError] = useState<string | null>(null)

  const [searchParams] = useSearchParams()
  const initialSearchParam = searchParams.get('search') || ''

  // Filters & Pagination
  const [accountTypeTab, setAccountTypeTab] = useState<'real' | 'all' | 'test'>('real')
  const [searchQuery, setSearchQuery] = useState(initialSearchParam)
  // Typing updates searchQuery at once; requests use the debounced value (one request per pause, not per key).
  // It starts from the deep-linked ?search= value so the first request is already filtered.
  const [debouncedSearch, setDebouncedSearch] = useState(initialSearchParam)
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchQuery), 300)
    return () => clearTimeout(t)
  }, [searchQuery])
  const latestRequest = useRef(0)
  const [statusFilter, setStatusFilter] = useState<'all' | 'online' | 'active' | 'inactive'>('all')
  // Account status (profiles.status): same values and labels as the User Directory.
  const [accountStatusFilter, setAccountStatusFilter] = useState<'all' | StoredAccountStatus>('all')
  const [sortBy, setSortBy] = useState<'registration_date' | 'last_active' | 'full_name'>('registration_date')
  const [sortOrder, setSortOrder] = useState<'desc' | 'asc'>('desc')
  const [page, setPage] = useState<number>(1)
  const [totalPages, setTotalPages] = useState<number>(1)
  const [totalCount, setTotalCount] = useState<number>(0)
  const [pageSize, setPageSize] = useState<number>(20)

  // Detail Modal State
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null)

  // Deep link from Users & Access Control or global search:
  // - /dashboard/customers?customer=<id> opens that customer.
  // - /dashboard/customers?search=<query> pre-populates search query.
  useEffect(() => {
    const linked = searchParams.get('customer')
    if (linked) setSelectedCustomerId(linked)

    const param = searchParams.get('search')
    if (param !== null) {
      setSearchQuery(param)
      setPage(1)
    }
  }, [searchParams])

  // Backup & UI state
  const [isBackingUp, setIsBackingUp] = useState<boolean>(false)
  const [backupMessage, setBackupMessage] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [autoRefresh, setAutoRefresh] = useState<boolean>(true)

  // The table requests one page from the server (filtering, sorting and paging run in the database).
  const loadData = useCallback(async (showLoadingSpinner = true) => {
    const requestId = ++latestRequest.current
    if (showLoadingSpinner) setLoading(true)
    setError(null)
    try {
      const listRes = await fetchCustomers({
        search: debouncedSearch,
        status: statusFilter,
        accountStatus: accountStatusFilter,
        sortBy,
        sortOrder,
        page,
        limit: pageSize,
        accountType: accountTypeTab,
      })

      if (requestId !== latestRequest.current) return  // a newer request superseded this one
      setCustomers(listRes.customers || [])
      setTotalPages(listRes.pagination.totalPages || 1)
      setTotalCount(listRes.pagination.total || 0)
      // The server serves the last page when the requested one no longer exists (e.g. the list shrank).
      if (listRes.pagination.page && listRes.pagination.page !== page) setPage(listRes.pagination.page)
    } catch (err: unknown) {
      if (requestId !== latestRequest.current) return
      setError(err instanceof Error ? err.message : 'Failed to retrieve customer data from centralized database.')
    } finally {
      if (showLoadingSpinner && requestId === latestRequest.current) setLoading(false)
    }
  }, [debouncedSearch, statusFilter, accountStatusFilter, sortBy, sortOrder, page, pageSize, accountTypeTab])

  useEffect(() => {
    void loadData(true)
  }, [loadData])

  // Summary cards depend only on the account tab, not on search/sort/page: fetched on tab change and on refresh.
  const latestSummary = useRef(0)
  const loadSummary = useCallback(async () => {
    const requestId = ++latestSummary.current
    try {
      const summaryRes = await fetchCustomerSummary(accountTypeTab)
      if (requestId === latestSummary.current) setSummary(summaryRes)
    } catch (err: unknown) {
      if (requestId === latestSummary.current) {
        setError(err instanceof Error ? err.message : 'Failed to retrieve customer summary.')
      }
    }
  }, [accountTypeTab])

  useEffect(() => {
    void loadSummary()
  }, [loadSummary])

  const refreshAll = useCallback(
    (showLoadingSpinner = true) => Promise.all([loadData(showLoadingSpinner), loadSummary()]),
    [loadData, loadSummary],
  )

  // Periodic Auto-Refresh (30 seconds)
  useEffect(() => {
    if (!autoRefresh) return
    const interval = setInterval(() => {
      if (document.visibilityState !== 'hidden') void refreshAll(false)  // no background-tab polling
    }, 30000)
    return () => clearInterval(interval)
  }, [autoRefresh, refreshAll])

  const handleCopy = (text: string, id: string) => {
    navigator.clipboard.writeText(text).catch(() => { })
    setCopiedId(id)
    setTimeout(() => setCopiedId(null), 2000)
  }

  // Full snapshot of the customer records in Supabase (JSON download); replaces the old local SQLite "backup".
  const handleExportSnapshot = async () => {
    setIsBackingUp(true)
    setBackupMessage(null)
    try {
      await exportCustomersCsv(accountTypeTab, 'json')
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Snapshot export failed')
    } finally {
      setIsBackingUp(false)
    }
  }

  const [isExporting, setIsExporting] = useState<boolean>(false)
  const [isSyncing, setIsSyncing] = useState<boolean>(false)

  const handleExportCsv = async () => {
    try {
      setIsExporting(true)
      await exportCustomersCsv(accountTypeTab)
    } catch (err: unknown) {
      setError(err instanceof Error ? `Export failed: ${err.message}` : 'Export failed')
    } finally {
      setIsExporting(false)
    }
  }

  const handleSyncCognito = async () => {
    try {
      setIsSyncing(true)
      const res = await syncCognitoCustomers()
      setBackupMessage(
        `Cognito sync complete: ${res.syncedCount} Cognito users read, ${res.newCount} new profiles created, ` +
          `${res.existingCount} already present, ${res.skippedCount} skipped (unconfirmed, disabled or unverified)` +
          (res.conflictCount ? `, ${res.conflictCount} email conflicts` : '') +
          (res.failedCount ? `, ${res.failedCount} failed` : '') +
          '.',
      )
      setTimeout(() => setBackupMessage(null), 10000)
      await refreshAll(true)
    } catch (err: unknown) {
      setError(err instanceof Error ? `Synchronization failed: ${err.message}` : 'Synchronization failed')
    } finally {
      setIsSyncing(false)
    }
  }

  const renderStatusBadge = (status: ActivityStatus) => {
    switch (status) {
      case 'Online':
        return (
          <span className="cust-status-badge cust-status-badge--online">
            <span className="cust-pulse-dot" />
            <span>Online</span>
          </span>
        )
      case 'Active':
        return (
          <span className="cust-status-badge cust-status-badge--active">
            <UserCheck size={12} />
            <span>Active</span>
          </span>
        )
      case 'Inactive':
        return (
          <span className="cust-status-badge cust-status-badge--inactive">
            <UserX size={12} />
            <span>Inactive (5d+)</span>
          </span>
        )
      default:
        return <span className="cust-status-badge">{status}</span>
    }
  }

  return (
    <DashboardLayout
      pageTitle="Customer Management"
      breadcrumb={[
        { label: 'Dashboard', to: '/dashboard' },
        { label: 'Customer Management' },
      ]}
      heading="Customer Database & Activity Monitor"
      description="Centralized customer profile store, real-time presence tracking, and 5-day inactivity monitor."
      backButtonTo="/dashboard"
      backButtonLabel="Back to Dashboard"
    >
      {/* ── Top Alert Banner if Backup Message Present ── */}
      {backupMessage && (
        <div className="dash-alert dash-alert--success" style={{ marginBottom: 16 }}>
          <Database size={16} />
          <span>{backupMessage}</span>
          <button type="button" onClick={() => setBackupMessage(null)} style={{ marginLeft: 'auto', background: 'none', border: 'none', cursor: 'pointer', color: 'inherit' }}>
            <X size={14} />
          </button>
        </div>
      )}

      {/* ── Bento Metrics Row (Summary Cards) ── */}
      <div className="dash-stats-row" style={{ marginBottom: 24 }}>
        {/* Total Customers */}
        <Tilt max={5} className="dash-stat-tilt">
          <div className="dash-stat-card glass glass--lift">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
              <span className="dash-stat-label engrave">
                {accountTypeTab === 'real' ? 'Real Customers' : accountTypeTab === 'test' ? 'Test Accounts' : 'Total Customers'}
              </span>
              <Users size={16} style={{ color: 'var(--brand-hi)', opacity: 0.8 }} />
            </div>
            <div className="dash-stat-value readout">
              <Counter to={accountTypeTab === 'real' ? (summary.total_real ?? summary.active_count ?? summary.total) : accountTypeTab === 'test' ? (summary.total_test ?? summary.active_count ?? summary.total) : summary.total} />
            </div>
            <small style={{ color: 'var(--ink-4)', fontSize: '0.74rem', marginTop: 4, display: 'block' }}>
              Persistent Database Records
            </small>
          </div>
        </Tilt>

        {/* Online Customers */}
        <Tilt max={5} className="dash-stat-tilt">
          <div className="dash-stat-card glass glass--lift" style={{ borderLeft: '3px solid var(--cx-accent)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
              <span className="dash-stat-label engrave" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span className="cust-pulse-dot" style={{ display: 'inline-block' }} />
                Online Now
              </span>
              <Radio size={16} style={{ color: 'var(--cx-accent)' }} />
            </div>
            <div className="dash-stat-value readout" style={{ color: 'var(--cx-accent)' }}>
              <Counter to={summary.online} />
            </div>
            <small style={{ color: 'var(--ink-4)', fontSize: '0.74rem', marginTop: 4, display: 'block' }}>
              {summary.onlineTrackingAvailable ? 'Heartbeat within previous 2 minutes' : 'Heartbeat data is not stored in Supabase'}
            </small>
          </div>
        </Tilt>

        {/* Active Customers */}
        <Tilt max={5} className="dash-stat-tilt">
          <div className="dash-stat-card glass glass--lift" style={{ borderLeft: '3px solid var(--cx-info)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
              <span className="dash-stat-label engrave">Active Clients</span>
              <Clock size={16} style={{ color: 'var(--cx-info)' }} />
            </div>
            <div className="dash-stat-value readout" style={{ color: 'var(--cx-info)' }}>
              <Counter to={summary.active} />
            </div>
            <small style={{ color: 'var(--ink-4)', fontSize: '0.74rem', marginTop: 4, display: 'block' }}>
              Last recorded activity within 5 days
            </small>
          </div>
        </Tilt>

        {/* Inactive Customers */}
        <Tilt max={5} className="dash-stat-tilt">
          <div className="dash-stat-card glass glass--lift" style={{ borderLeft: '3px solid var(--cx-warn)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
              <span className="dash-stat-label engrave">Inactive</span>
              <UserX size={16} style={{ color: 'var(--cx-warn)' }} />
            </div>
            <div className="dash-stat-value readout" style={{ color: 'var(--cx-warn)' }}>
              <Counter to={summary.inactive} />
            </div>
            <small style={{ color: 'var(--ink-4)', fontSize: '0.74rem', marginTop: 4, display: 'block' }}>
              Never logged in or inactive &gt; 5 days
            </small>
          </div>
        </Tilt>
      </div>

      {/* ── Retention Notice Pill ── */}
      <div className="cust-retention-pill">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: '0.82rem', color: 'var(--ink-3)' }}>
          <ShieldCheck size={16} style={{ color: 'var(--brand-hi, var(--cx-accent))' }} />
          <span>
            <strong style={{ color: 'var(--ink)' }}>Persistent Customer Retention Policy:</strong> Inactive customers are retained permanently and never purged from the database. Activity statuses auto-update upon return.
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button
            type="button"
            className="dash-btn-ghost"
            style={{ padding: '6px 12px', fontSize: '0.76rem', display: 'flex', alignItems: 'center', gap: 6 }}
            onClick={handleExportSnapshot}
            disabled={isBackingUp}
            title="Download a JSON snapshot of every customer record in this view"
          >
            <Download size={13} />
            <span>{isBackingUp ? 'Exporting...' : 'Export Snapshot'}</span>
          </button>

          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.76rem', color: 'var(--ink-4)', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
              style={{ cursor: 'pointer' }}
            />
            <span>Auto-refresh (30s)</span>
          </label>
        </div>
      </div>

      {/* ── Account Classification Tabs: Real Customers | All Customers | Test Accounts ── */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          marginBottom: 16,
          flexWrap: 'wrap',
        }}
      >
        {[
          { id: 'real' as const, label: 'Real Customers', count: summary.total_real ?? 0, icon: UserCheck },
          { id: 'all' as const, label: 'All Customers', count: summary.total, icon: Users },
          { id: 'test' as const, label: 'Test Accounts', count: summary.total_test ?? 0, icon: UserX },
        ].map((tab) => {
          const isActive = accountTypeTab === tab.id
          const Icon = tab.icon
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setAccountTypeTab(tab.id)
                setPage(1)
              }}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 8,
                padding: '8px 16px',
                borderRadius: 8,
                fontSize: '0.84rem',
                fontWeight: isActive ? 600 : 500,
                color: isActive ? 'var(--cx-accent)' : 'var(--ink-3)',
                background: isActive ? 'rgba(118, 185, 0, 0.12)' : 'var(--cx-surface)',
                border: isActive ? '1px solid rgba(163, 230, 53, 0.4)' : '1px solid var(--cx-border)',
                cursor: 'pointer',
                transition: 'all 0.18s ease',
              }}
            >
              <Icon size={15} style={{ color: isActive ? 'var(--cx-accent)' : 'var(--ink-4)' }} />
              <span>{tab.label}</span>
              <span
                style={{
                  fontFamily: 'var(--font-mono)',
                  fontSize: '0.72rem',
                  padding: '2px 7px',
                  borderRadius: 10,
                  background: isActive ? 'rgba(163, 230, 53, 0.22)' : 'var(--cx-surface)',
                  color: isActive ? 'var(--cx-accent)' : 'var(--ink-4)',
                  fontWeight: 600,
                }}
              >
                {tab.count}
              </span>
            </button>
          )
        })}
      </div>

      {/* ── Toolbar: Search, Status Tabs & Sorting ── */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 16,
          marginBottom: 16,
          flexWrap: 'wrap',
        }}
      >
        {/* Left: Search & Filter Tabs */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', flex: 1 }}>
          {/* Search Box */}
          <div className="dash-input-wrap well" style={{ width: '100%', maxWidth: '320px' }}>
            <span className="dash-input-prefix">
              <Search size={15} style={{ color: 'var(--ink-4)' }} />
            </span>
            <input
              type="text"
              className="dash-input dash-input-has-prefix"
              style={{ padding: '8px 12px 8px 34px', fontSize: '0.84rem' }}
              placeholder="Search by name, email, ID, org..."
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value)
                setPage(1)
              }}
            />
          </div>

          {/* Filter Chips: activity (presence-based) */}
          <div className="dash-presets-row" style={{ marginTop: 0 }} role="group" aria-label="Activity status filter">
            <span className="engrave" style={{ fontSize: '0.66rem', alignSelf: 'center' }}>Activity</span>
            {[
              { key: 'all', label: `All Statuses (${summary.active_count ?? summary.total})` },
              { key: 'online', label: `Online (${summary.online})` },
              { key: 'active', label: `Active (${summary.active})` },
              { key: 'inactive', label: `Inactive (${summary.inactive})` },
            ].map((f) => (
              <button
                key={f.key}
                type="button"
                className={`dash-preset-chip ${statusFilter === f.key ? 'is-active' : ''}`}
                onClick={() => {
                  setStatusFilter(f.key as any)
                  setPage(1)
                }}
              >
                {f.label}
              </button>
            ))}
          </div>
          {/* Filter Chips: account status (profiles.status), identical to the User Directory */}
          <div className="dash-presets-row" style={{ marginTop: 0 }} role="group" aria-label="Account status filter">
            <span className="engrave" style={{ fontSize: '0.66rem', alignSelf: 'center' }}>Account</span>
            {(['all', ...ACCOUNT_STATUSES] as const).map((key) => (
              <button
                key={key}
                type="button"
                className={`dash-preset-chip ${accountStatusFilter === key ? 'is-active' : ''}`}
                aria-pressed={accountStatusFilter === key}
                onClick={() => {
                  setAccountStatusFilter(key)
                  setPage(1)
                }}
              >
                {key === 'all' ? 'All Accounts' : ACCOUNT_STATUS_LABELS[key]}
              </button>
            ))}
          </div>
        </div>

        {/* Right: Sorting & Refresh */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <select
            className="dash-input"
            style={{ padding: '6px 12px', fontSize: '0.8rem', width: 'auto', background: 'var(--surface-well)' }}
            value={`${sortBy}:${sortOrder}`}
            onChange={(e) => {
              const [sb, so] = e.target.value.split(':') as [any, any]
              setSortBy(sb)
              setSortOrder(so)
              setPage(1)
            }}
          >
            <option value="registration_date:desc">Newest Registered</option>
            <option value="registration_date:asc">Oldest Registered</option>
            <option value="last_active:desc">Recently Active</option>
            <option value="last_active:asc">Least Recently Active</option>
            <option value="full_name:asc">Name (A-Z)</option>
          </select>

          <button
            type="button"
            className="dash-btn-ghost"
            style={{ padding: '8px 12px', fontSize: '0.82rem', display: 'flex', alignItems: 'center', gap: 6 }}
            onClick={handleSyncCognito}
            disabled={isSyncing}
            title="Synchronize registered customers with central database"
          >
            <RefreshCw size={14} className={isSyncing ? 'spin-icon' : ''} />
            <span>{isSyncing ? 'Syncing...' : 'Sync Cognito'}</span>
          </button>

          <button
            type="button"
            className="dash-btn-ghost"
            style={{ padding: '8px 12px', fontSize: '0.82rem', display: 'flex', alignItems: 'center', gap: 6 }}
            onClick={handleExportCsv}
            disabled={isExporting}
            title="Export all customers to CSV"
          >
            <Download size={14} className={isExporting ? 'spin-icon' : ''} />
            <span>{isExporting ? 'Exporting...' : 'Export CSV'}</span>
          </button>

          <button
            type="button"
            className="dash-btn-ghost"
            style={{ padding: '8px 12px', fontSize: '0.82rem', display: 'flex', alignItems: 'center', gap: 6 }}
            onClick={() => void refreshAll(true)}
            disabled={loading}
            title="Refresh customer database"
          >
            <RefreshCw size={14} className={loading ? 'spin-icon' : ''} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* ── Error Banner ── */}
      {error && (
        <div className="dash-alert dash-alert--danger" style={{ marginBottom: 16 }}>
          <AlertCircle size={16} />
          <span>{error}</span>
          <button type="button" className="dash-btn-ghost" style={{ marginLeft: 'auto', padding: '4px 8px' }} onClick={() => void refreshAll(true)}>
            Retry
          </button>
        </div>
      )}

      {/* ── Customers Database Table ── */}
      <div className="dash-card glass glass--lift" style={{ padding: 0, position: 'relative' }}>
        <div className="dash-table-wrap">
          <table className="dash-table">
            <thead>
              <tr>
                <th style={{ width: '28%' }}>Customer</th>
                <th style={{ width: '20%' }}>Customer ID</th>
                <th style={{ width: '20%' }}>Organization</th>
                <th style={{ width: '11%' }}>Account Status</th>
                <th style={{ width: '11%' }}>Activity Status</th>
                <th style={{ width: '10%', textAlign: 'right' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {loading && customers.length === 0 ? (
                <tr>
                  <td colSpan={6} style={{ textAlign: 'center', padding: '60px 20px', color: 'var(--ink-4)' }}>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
                      <RefreshCw size={18} className="spin-icon" style={{ color: 'var(--brand-hi)' }} />
                      <span>Loading centralized customer database...</span>
                    </div>
                  </td>
                </tr>
              ) : customers.length === 0 ? (
                <tr>
                  <td colSpan={6} style={{ textAlign: 'center', padding: '60px 20px', color: 'var(--ink-4)' }}>
                    <div style={{ maxWidth: 360, margin: '0 auto' }}>
                      <Users size={32} style={{ opacity: 0.3, marginBottom: 12 }} />
                      <div style={{ fontWeight: 600, color: 'var(--ink)', marginBottom: 4 }}>No Customers Found</div>
                      <div style={{ fontSize: '0.82rem' }}>
                        {searchQuery ? `No results matching "${searchQuery}". Try broadening your search.` : 'No customer records found matching this status filter.'}
                      </div>
                    </div>
                  </td>
                </tr>
              ) : (
                customers.map((c) => {
                  const fallbackName = c.full_name || 'Name not provided'
                  const initials = fallbackName
                    .split(' ')
                    .map((n) => n[0])
                    .slice(0, 2)
                    .join('')
                    .toUpperCase()

                  return (
                    <tr key={c.customer_id} style={{ cursor: 'pointer' }} onClick={() => setSelectedCustomerId(c.cognito_sub)}>
                      <td>
                        <div className="dash-user-cell">
                          <div className="dash-user-avatar" style={{ background: c.activity_status === 'Online' ? 'rgba(80, 227, 150, 0.18)' : undefined, color: c.activity_status === 'Online' ? 'var(--cx-accent)' : undefined }}>
                            {initials}
                          </div>
                          <div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              <span style={{ fontWeight: 600, color: 'var(--ink)' }}>{fallbackName}</span>
                              {c.is_test_account && (
                                <span
                                  className="tag tag--clay"
                                  style={{
                                    fontSize: '0.66rem',
                                    padding: '1px 6px',
                                    borderRadius: 4,
                                    color: 'var(--cx-warn)',
                                    borderColor: 'rgba(245, 158, 11, 0.3)',
                                    background: 'rgba(245, 158, 11, 0.1)',
                                    fontWeight: 600,
                                  }}
                                  title="Synthetic automated test profile"
                                >
                                  Test Profile
                                </span>
                              )}
                            </div>
                            <div style={{ fontFamily: 'var(--font-mono)', fontSize: '0.74rem', color: 'var(--ink-3)' }}>
                              {c.email}
                            </div>
                          </div>
                        </div>
                      </td>

                      <td>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }} title={`Cognito Member ID: ${c.cognito_sub}`}>
                          <span
                            style={{
                              fontFamily: 'var(--font-mono)',
                              fontSize: '0.74rem',
                              color: 'var(--ink-3)',
                              cursor: 'help',
                              borderBottom: '1px dotted var(--cx-border)',
                            }}
                            title={`Cognito Member ID: ${c.cognito_sub}`}
                          >
                            {c.customer_id.length > 16 ? `${c.customer_id.slice(0, 16)}...` : c.customer_id}
                          </span>
                          <button
                            type="button"
                            className="dash-btn-ghost"
                            style={{ padding: 4, borderRadius: 4 }}
                            onClick={(e) => {
                              e.stopPropagation()
                              handleCopy(c.cognito_sub, `cid-${c.customer_id}`)
                            }}
                            title="Copy Cognito Member ID"
                          >
                            {copiedId === `cid-${c.customer_id}` ? <Check size={12} style={{ color: 'var(--cx-accent)' }} /> : <Copy size={12} />}
                          </button>
                        </div>
                      </td>

                      <td>
                        <div style={{ fontSize: '0.84rem', color: c.organization ? 'var(--ink)' : 'var(--ink-4)', fontWeight: c.organization ? 500 : 400 }}>
                          {c.organization || 'Not assigned'}
                        </div>
                      </td>

                      <td>
                        <AccountStatusBadge status={c.account_status} />
                      </td>

                      <td>
                        {renderStatusBadge(c.activity_status)}
                      </td>

                      <td style={{ textAlign: 'right' }}>
                        <button
                          type="button"
                          className="dash-btn-ghost"
                          style={{ padding: '6px 12px', fontSize: '0.76rem', display: 'inline-flex', alignItems: 'center', gap: 6 }}
                          onClick={(e) => {
                            e.stopPropagation()
                            setSelectedCustomerId(c.cognito_sub)
                          }}
                        >
                          <Eye size={13} />
                          <span>View Details</span>
                        </button>
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>

        {/* ── Table Footer & Pagination ── */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '12px 18px',
            borderTop: '1px solid var(--cx-border)',
            fontSize: '0.8rem',
            color: 'var(--ink-3)',
            flexWrap: 'wrap',
            gap: 12,
          }}
        >
          <div>
            Showing <strong style={{ color: 'var(--ink)' }}>{customers.length}</strong> of{' '}
            <strong style={{ color: 'var(--ink)' }}>{totalCount}</strong> customer records
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span>Per page:</span>
              <select
                className="dash-input"
                style={{ padding: '4px 8px', fontSize: '0.78rem', width: 'auto' }}
                value={pageSize}
                onChange={(e) => {
                  setPageSize(Number(e.target.value))
                  setPage(1)
                }}
              >
                <option value={10}>10</option>
                <option value={20}>20</option>
                <option value={50}>50</option>
              </select>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                className="dash-btn-ghost"
                style={{ padding: '6px 10px' }}
                disabled={page <= 1}
                aria-label="Previous page"
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                <ChevronLeft size={14} />
              </button>
              <span>
                Page <strong style={{ color: 'var(--ink)' }}>{page}</strong> of{' '}
                <strong style={{ color: 'var(--ink)' }}>{totalPages}</strong>
              </span>
              <button
                type="button"
                className="dash-btn-ghost"
                style={{ padding: '6px 10px' }}
                disabled={page >= totalPages}
                aria-label="Next page"
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              >
                <ChevronRight size={14} />
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* ── Customer Details Modal (tabbed) ── */}
      {selectedCustomerId && (
        <CustomerDetailsModal
          key={selectedCustomerId}
          customerId={selectedCustomerId}
          renderStatusBadge={renderStatusBadge}
          onClose={() => setSelectedCustomerId(null)}
        />
      )}

      {/* ── CSS for Pulse Dots ── */}
      <style>{`
        .cust-status-badge {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 4px 10px;
          border-radius: 9999px;
          font-size: 0.74rem;
          font-weight: 600;
          letter-spacing: 0.02em;
        }
        .cust-status-badge--online {
          background: rgba(80, 227, 150, 0.12);
          color: #6ee0a1;
          border: 1px solid rgba(80, 227, 150, 0.3);
        }
        .cust-status-badge--active {
          background: rgba(94, 234, 212, 0.12);
          color: #5eead4;
          border: 1px solid rgba(94, 234, 212, 0.3);
        }
        .cust-status-badge--inactive {
          background: rgba(245, 158, 11, 0.12);
          color: #fbbf24;
          border: 1px solid rgba(245, 158, 11, 0.3);
        }
        .cust-pulse-dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: #50e396;
          box-shadow: 0 0 8px rgba(80, 227, 150, 0.6);
          animation: custPulse 1.8s infinite;
        }
        @keyframes custPulse {
          0% { transform: scale(0.9); opacity: 0.8; box-shadow: 0 0 0 0 rgba(80, 227, 150, 0.7); }
          70% { transform: scale(1.1); opacity: 1; box-shadow: 0 0 0 6px rgba(80, 227, 150, 0); }
          100% { transform: scale(0.9); opacity: 0.8; box-shadow: 0 0 0 0 rgba(80, 227, 150, 0); }
        }
        .spin-icon {
          animation: spin 1s linear infinite;
        }
        @keyframes spin {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
      `}</style>
    </DashboardLayout>
  )
}
