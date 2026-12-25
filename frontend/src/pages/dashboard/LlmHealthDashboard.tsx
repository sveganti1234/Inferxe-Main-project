import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Info,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
  XCircle,
} from 'lucide-react'
import { DashboardLayout } from '../../components/dashboard/DashboardLayout'
import { LlmModelHealthPanel } from '../../components/dashboard/LlmModelHealthPanel'
import { usePageMeta } from '../../lib/hooks'
import {
  LlmProviderHealthSummary,
  LlmSystemHealthSummaryResponse,
  fetchLlmHealthHistory,
  fetchLlmHealthSummary,
  fetchLlmProviderHealth,
  runLlmHealthCheck,
} from '../../lib/llmHealthApi'

type ActiveTab = 'providers' | 'models' | 'history' | 'readiness'

function getStatusStyle(status: string) {
  switch ((status || 'unknown').toLowerCase()) {
    case 'healthy':
      return {
        bg: 'rgba(16, 185, 129, 0.15)',
        text: '#34d399',
        border: 'rgba(16, 185, 129, 0.35)',
        icon: <CheckCircle2 size={13} />,
        label: 'Healthy',
      }
    case 'degraded':
      return {
        bg: 'rgba(245, 158, 11, 0.15)',
        text: '#fbbf24',
        border: 'rgba(245, 158, 11, 0.35)',
        icon: <AlertTriangle size={13} />,
        label: 'Degraded',
      }
    case 'unhealthy':
      return {
        bg: 'rgba(239, 68, 68, 0.15)',
        text: '#f87171',
        border: 'rgba(239, 68, 68, 0.35)',
        icon: <XCircle size={13} />,
        label: 'Unhealthy',
      }
    default:
      return {
        bg: 'rgba(156, 163, 175, 0.15)',
        text: 'var(--cx-text-3)',
        border: 'rgba(156, 163, 175, 0.3)',
        icon: <Clock size={13} />,
        label: 'Unknown',
      }
  }
}

function StatusBadge({ status }: { status: string }) {
  const s = getStatusStyle(status)
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        padding: '4px 10px',
        borderRadius: '999px',
        fontSize: '12px',
        fontWeight: 600,
        backgroundColor: s.bg,
        color: s.text,
        border: `1px solid ${s.border}`,
      }}
    >
      {s.icon}
      {s.label}
    </span>
  )
}

function formatDate(iso?: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString()
}

const cardStyle: React.CSSProperties = {
  backgroundColor: 'var(--cx-surface, #0f1612)',
  border: '1px solid var(--cx-border, rgba(255,255,255,0.08))',
  borderRadius: '14px',
  padding: '18px 20px',
}

export default function LlmHealthDashboard() {
  usePageMeta(
    'LLM Health & Diagnostic Engine · Inferxe Admin',
    'Monitor LLM provider availability, response latency, health scores, endpoint reliability and historical diagnostics across the Inferxe platform.',
  )

  const [activeTab, setActiveTab] = useState<ActiveTab>('providers')
  const [summary, setSummary] = useState<LlmSystemHealthSummaryResponse | null>(null)
  const [history, setHistory] = useState<LlmProviderHealthSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [runningCheck, setRunningCheck] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [banner, setBanner] = useState<string | null>(null)

  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<string>('all')
  const [historyProviderFilter, setHistoryProviderFilter] = useState<string>('')
  const [historyStatusFilter, setHistoryStatusFilter] = useState<string>('')
  const [readinessProviderId, setReadinessProviderId] = useState<string>('')
  const [evaluatingReadiness, setEvaluatingReadiness] = useState(false)
  const [evaluatedReadiness, setEvaluatedReadiness] = useState<LlmProviderHealthSummary | null>(null)

  const [selectedProvider, setSelectedProvider] = useState<LlmProviderHealthSummary | null>(null)

  const loadData = useCallback(
    async (isManual = false) => {
      if (isManual) setRefreshing(true)
      else setLoading(true)
      setError(null)
      try {
        const [sumRes, histRes] = await Promise.all([
          fetchLlmHealthSummary(),
          fetchLlmHealthHistory({
            provider_id: historyProviderFilter || undefined,
            status: historyStatusFilter || undefined,
            limit: 50,
            offset: 0,
          }),
        ])
        setSummary(sumRes)
        setHistory(histRes.items)
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load LLM health data.')
      } finally {
        setLoading(false)
        setRefreshing(false)
      }
    },
    [historyProviderFilter, historyStatusFilter],
  )

  useEffect(() => {
    void loadData()
  }, [loadData])

  const handleRunHealthCheck = async () => {
    if (runningCheck) return
    setRunningCheck(true)
    setError(null)
    setBanner(null)
    try {
      const res = await runLlmHealthCheck({
        include_disabled: false,
        include_unconfigured: true,
        persist_history: true,
      })
      setSummary(res)
      const histRes = await fetchLlmHealthHistory({
        provider_id: historyProviderFilter || undefined,
        status: historyStatusFilter || undefined,
        limit: 50,
        offset: 0,
      })
      setHistory(histRes.items)
      if (res.persisted === false) {
        setBanner(
          res.persistence_warning ||
            'Health check completed, but saving history to the database failed.',
        )
      } else {
        setBanner(
          `Health check completed: ${res.healthy_count} healthy, ${res.degraded_count} degraded, ${res.unhealthy_count} unhealthy.`,
        )
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to run LLM health check.')
    } finally {
      setRunningCheck(false)
    }
  }

  const handleViewDiagnostics = async (provider: LlmProviderHealthSummary) => {
    try {
      const latest = await fetchLlmProviderHealth(provider.provider_id)
      setSelectedProvider(latest)
    } catch {
      setSelectedProvider(provider)
    }
  }

  const providers = useMemo(() => summary?.providers ?? [], [summary])

  const readinessProvider = useMemo(() => {
    if (providers.length === 0) return null
    return providers.find((p) => p.provider_id === readinessProviderId) ?? providers[0]
  }, [providers, readinessProviderId])

  const handleEvaluateReadiness = async () => {
    if (!readinessProvider || evaluatingReadiness) return
    setEvaluatingReadiness(true)
    try {
      const latest = await fetchLlmProviderHealth(readinessProvider.provider_id)
      setEvaluatedReadiness(latest)
    } catch {
      setEvaluatedReadiness(readinessProvider)
    } finally {
      setEvaluatingReadiness(false)
    }
  }

  const filteredProviders = useMemo(() => {
    const q = search.trim().toLowerCase()
    return providers.filter((p) => {
      const matchesQuery =
        !q ||
        p.provider_id.toLowerCase().includes(q) ||
        p.display_name.toLowerCase().includes(q)
      const matchesStatus =
        statusFilter === 'all' || p.status.toLowerCase() === statusFilter
      return matchesQuery && matchesStatus
    })
  }, [providers, search, statusFilter])

  const avgScore = useMemo(() => {
    const scored = providers
      .map((p) => p.score)
      .filter((s): s is number => s !== null && s !== undefined)
    if (scored.length === 0) return '—'
    const avg = scored.reduce((a, b) => a + b, 0) / scored.length
    return avg.toFixed(1)
  }, [providers])

  const statusBannerMessage = useMemo(() => {
    if (error) return { tone: 'error', text: `Provider health data unavailable: ${error}` }
    if (!summary || summary.total_providers === 0) {
      return {
        tone: 'info',
        text: 'No persisted LLM health records yet. Click "Run Health Check" to evaluate registered providers.',
      }
    }
    if (summary.unhealthy_count > 0) {
      return {
        tone: 'warn',
        text: `${summary.unhealthy_count} provider(s) unhealthy and ${summary.degraded_count} degraded.`,
      }
    }
    if (summary.degraded_count > 0) {
      return {
        tone: 'warn',
        text: `Some providers experiencing degraded performance (${summary.degraded_count} degraded).`,
      }
    }
    return { tone: 'ok', text: 'All monitored LLM providers are operational.' }
  }, [error, summary])

  return (
    <DashboardLayout
      pageTitle="LLM Health & Diagnostic Engine"
      breadcrumb={[]}
    >
      <div style={{ maxWidth: '1440px', margin: '0 auto', width: '100%', paddingBottom: '48px' }}>
        {/* Top Header Bar */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '16px',
            marginBottom: '24px',
          }}
        >
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '6px' }}>
              <div
                style={{
                  width: '36px',
                  height: '36px',
                  borderRadius: '10px',
                  backgroundColor: 'rgba(16, 185, 129, 0.15)',
                  border: '1px solid rgba(16, 185, 129, 0.3)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: 'var(--cx-accent)',
                }}
              >
                <Activity size={20} />
              </div>
              <h1
                style={{
                  fontSize: '24px',
                  fontWeight: 700,
                  color: 'var(--cx-text)',
                  margin: 0,
                  letterSpacing: '-0.02em',
                }}
              >
                LLM Health &amp; Diagnostic Engine
              </h1>
            </div>
            <p style={{ fontSize: '14px', color: 'var(--cx-text-3)', margin: 0 }}>
              Monitor LLM provider availability, response latency, health scores, endpoint reliability and historical diagnostics across the Inferxe platform.
            </p>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <button
              type="button"
              onClick={() => void loadData(true)}
              disabled={refreshing || loading || runningCheck}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
                padding: '9px 14px',
                borderRadius: '10px',
                border: '1px solid var(--cx-border)',
                backgroundColor: 'var(--cx-surface)',
                color: 'var(--cx-text)',
                fontSize: '13px',
                fontWeight: 600,
                cursor: 'pointer',
                opacity: refreshing || loading ? 0.6 : 1,
              }}
            >
              <RefreshCw size={15} />
              Refresh Providers
            </button>
            <button
              type="button"
              onClick={() => void handleRunHealthCheck()}
              disabled={runningCheck}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
                padding: '9px 16px',
                borderRadius: '10px',
                border: 'none',
                backgroundColor: 'var(--cx-accent, #10b981)',
                color: '#04120c',
                fontSize: '13px',
                fontWeight: 700,
                cursor: runningCheck ? 'wait' : 'pointer',
                opacity: runningCheck ? 0.7 : 1,
              }}
            >
              <Play size={14} />
              {runningCheck ? 'Running Check...' : 'Run Health Check'}
            </button>
          </div>
        </div>

        {/* Status Information Banner */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            padding: '12px 16px',
            borderRadius: '12px',
            marginBottom: '20px',
            fontSize: '13px',
            backgroundColor:
              statusBannerMessage.tone === 'error'
                ? 'rgba(239, 68, 68, 0.12)'
                : statusBannerMessage.tone === 'warn'
                  ? 'rgba(245, 158, 11, 0.12)'
                  : 'rgba(16, 185, 129, 0.10)',
            border:
              statusBannerMessage.tone === 'error'
                ? '1px solid rgba(239, 68, 68, 0.35)'
                : statusBannerMessage.tone === 'warn'
                  ? '1px solid rgba(245, 158, 11, 0.35)'
                  : '1px solid rgba(16, 185, 129, 0.28)',
            color:
              statusBannerMessage.tone === 'error'
                ? '#fca5a5'
                : statusBannerMessage.tone === 'warn'
                  ? '#fcd34d'
                  : 'var(--cx-text)',
          }}
        >
          {statusBannerMessage.tone === 'error' ? (
            <AlertCircle size={16} />
          ) : (
            <Info size={16} />
          )}
          <span>{banner || statusBannerMessage.text}</span>
        </div>

        {/* 5 Overview Cards */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
            gap: '16px',
            marginBottom: '24px',
          }}
        >
          <div style={cardStyle}>
            <div style={{ fontSize: '12px', color: 'var(--cx-text-3)', fontWeight: 600 }}>
              Total LLM Providers
            </div>
            <div style={{ fontSize: '28px', fontWeight: 700, color: 'var(--cx-text)', marginTop: '8px' }}>
              {summary?.total_providers ?? 0}
            </div>
            <div style={{ fontSize: '12px', color: 'var(--cx-text-3)', marginTop: '4px' }}>
              Registered in health registry
            </div>
          </div>
          <div style={{ ...cardStyle, borderColor: 'rgba(16, 185, 129, 0.28)' }}>
            <div style={{ fontSize: '12px', color: '#34d399', fontWeight: 600 }}>
              Healthy Providers
            </div>
            <div style={{ fontSize: '28px', fontWeight: 700, color: '#34d399', marginTop: '8px' }}>
              {summary?.healthy_count ?? 0}
            </div>
            <div style={{ fontSize: '12px', color: 'var(--cx-text-3)', marginTop: '4px' }}>
              Operating within thresholds
            </div>
          </div>
          <div style={{ ...cardStyle, borderColor: 'rgba(245, 158, 11, 0.28)' }}>
            <div style={{ fontSize: '12px', color: '#fbbf24', fontWeight: 600 }}>
              Degraded Providers
            </div>
            <div style={{ fontSize: '28px', fontWeight: 700, color: '#fbbf24', marginTop: '8px' }}>
              {summary?.degraded_count ?? 0}
            </div>
            <div style={{ fontSize: '12px', color: 'var(--cx-text-3)', marginTop: '4px' }}>
              Elevated latency or warnings
            </div>
          </div>
          <div style={{ ...cardStyle, borderColor: 'rgba(239, 68, 68, 0.28)' }}>
            <div style={{ fontSize: '12px', color: '#f87171', fontWeight: 600 }}>
              Unhealthy Providers
            </div>
            <div style={{ fontSize: '28px', fontWeight: 700, color: '#f87171', marginTop: '8px' }}>
              {summary?.unhealthy_count ?? 0}
            </div>
            <div style={{ fontSize: '12px', color: 'var(--cx-text-3)', marginTop: '4px' }}>
              Connectivity or auth failures
            </div>
          </div>
          <div style={cardStyle}>
            <div style={{ fontSize: '12px', color: 'var(--cx-text-3)', fontWeight: 600 }}>
              Average Health Score
            </div>
            <div style={{ fontSize: '28px', fontWeight: 700, color: 'var(--cx-text)', marginTop: '8px' }}>
              {avgScore}
            </div>
            <div style={{ fontSize: '12px', color: 'var(--cx-text-3)', marginTop: '4px' }}>
              Normalized 0–100 score
            </div>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div
          style={{
            display: 'flex',
            gap: '8px',
            borderBottom: '1px solid var(--cx-border)',
            marginBottom: '20px',
            flexWrap: 'wrap',
          }}
        >
          {(
            [
              ['providers', 'Provider Health & Diagnostics'],
              ['models', 'Model Health'],
              ['history', 'LLM Health Check History'],
              ['readiness', 'Provider Configuration & Readiness'],
            ] as const
          ).map(([key, label]) => {
            const active = activeTab === key
            return (
              <button
                key={key}
                type="button"
                onClick={() => setActiveTab(key)}
                style={{
                  padding: '10px 16px',
                  background: 'transparent',
                  border: 'none',
                  borderBottom: active ? '2px solid var(--cx-accent, #10b981)' : '2px solid transparent',
                  color: active ? 'var(--cx-accent, #10b981)' : 'var(--cx-text-3)',
                  fontSize: '13px',
                  fontWeight: active ? 700 : 500,
                  cursor: 'pointer',
                }}
              >
                {label}
              </button>
            )
          })}
        </div>

        {/* TAB 1: Provider Health & Diagnostics */}
        {activeTab === 'providers' && (
          <div style={cardStyle}>
            <div
              style={{
                display: 'flex',
                gap: '12px',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                marginBottom: '16px',
              }}
            >
              <div style={{ position: 'relative', minWidth: '240px', flex: '1 1 260px', maxWidth: '360px' }}>
                <Search
                  size={15}
                  style={{
                    position: 'absolute',
                    left: '12px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    color: 'var(--cx-text-3)',
                  }}
                />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search providers..."
                  style={{
                    width: '100%',
                    padding: '8px 12px 8px 36px',
                    borderRadius: '8px',
                    border: '1px solid var(--cx-border)',
                    backgroundColor: 'rgba(0,0,0,0.25)',
                    color: 'var(--cx-text)',
                    fontSize: '13px',
                  }}
                />
              </div>
              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                aria-label="Filter by status"
                style={{
                  padding: '8px 12px',
                  borderRadius: '8px',
                  border: '1px solid var(--cx-border)',
                  backgroundColor: 'rgba(0,0,0,0.25)',
                  color: 'var(--cx-text)',
                  fontSize: '13px',
                }}
              >
                <option value="all">All statuses</option>
                <option value="healthy">Healthy</option>
                <option value="degraded">Degraded</option>
                <option value="unhealthy">Unhealthy</option>
                <option value="unknown">Unknown</option>
              </select>
            </div>

            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid var(--cx-border)', color: 'var(--cx-text-3)', textAlign: 'left' }}>
                    <th style={{ padding: '10px 12px' }}>Provider Name</th>
                    <th style={{ padding: '10px 12px' }}>Provider ID</th>
                    <th style={{ padding: '10px 12px' }}>Status</th>
                    <th style={{ padding: '10px 12px' }}>Health Score</th>
                    <th style={{ padding: '10px 12px' }}>Latency (ms)</th>
                    <th style={{ padding: '10px 12px' }}>Configured</th>
                    <th style={{ padding: '10px 12px' }}>Enabled</th>
                    <th style={{ padding: '10px 12px' }}>Last Checked</th>
                    <th style={{ padding: '10px 12px', textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {loading ? (
                    <tr>
                      <td colSpan={9} style={{ padding: '32px', textAlign: 'center', color: 'var(--cx-text-3)' }}>
                        Loading LLM provider health...
                      </td>
                    </tr>
                  ) : filteredProviders.length === 0 ? (
                    <tr>
                      <td colSpan={9} style={{ padding: '32px', textAlign: 'center', color: 'var(--cx-text-3)' }}>
                        No LLM provider health records found.
                      </td>
                    </tr>
                  ) : (
                    filteredProviders.map((p) => {
                      const pct = p.score !== null && p.score !== undefined ? Math.max(0, Math.min(100, p.score)) : 0
                      return (
                        <tr key={p.provider_id} style={{ borderBottom: '1px solid var(--cx-border)' }}>
                          <td style={{ padding: '12px', fontWeight: 600, color: 'var(--cx-text)' }}>
                            {p.display_name}
                          </td>
                          <td style={{ padding: '12px', fontFamily: 'monospace', color: 'var(--cx-text-3)' }}>
                            {p.provider_id}
                          </td>
                          <td style={{ padding: '12px' }}>
                            <StatusBadge status={p.status} />
                          </td>
                          <td style={{ padding: '12px', minWidth: '120px' }}>
                            {p.score !== null && p.score !== undefined ? (
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <div
                                  style={{
                                    flex: 1,
                                    height: '6px',
                                    borderRadius: '999px',
                                    backgroundColor: 'rgba(255,255,255,0.08)',
                                    overflow: 'hidden',
                                  }}
                                >
                                  <div
                                    style={{
                                      width: `${pct}%`,
                                      height: '100%',
                                      backgroundColor:
                                        pct >= 80 ? '#10b981' : pct >= 50 ? '#f59e0b' : '#ef4444',
                                    }}
                                  />
                                </div>
                                <span style={{ fontSize: '12px', color: 'var(--cx-text)' }}>
                                  {p.score.toFixed(0)}
                                </span>
                              </div>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td style={{ padding: '12px', color: 'var(--cx-text)' }}>
                            {p.latency_ms !== null && p.latency_ms !== undefined
                              ? `${p.latency_ms.toFixed(1)} ms`
                              : '—'}
                          </td>
                          <td style={{ padding: '12px', color: 'var(--cx-text-3)' }}>
                            {p.configured ? 'Yes' : 'No'}
                          </td>
                          <td style={{ padding: '12px', color: 'var(--cx-text-3)' }}>
                            {p.enabled ? 'Yes' : 'No'}
                          </td>
                          <td style={{ padding: '12px', fontSize: '12px', color: 'var(--cx-text-3)' }}>
                            {formatDate(p.checked_at)}
                          </td>
                          <td style={{ padding: '12px', textAlign: 'right' }}>
                            <button
                              type="button"
                              onClick={() => void handleViewDiagnostics(p)}
                              style={{
                                padding: '6px 10px',
                                borderRadius: '7px',
                                border: '1px solid var(--cx-border)',
                                backgroundColor: 'rgba(255,255,255,0.04)',
                                color: 'var(--cx-text)',
                                fontSize: '12px',
                                cursor: 'pointer',
                              }}
                            >
                              Diagnostics
                            </button>
                          </td>
                        </tr>
                      )
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* TAB 2: LLM Health Check History */}
        {activeTab === 'models' && <LlmModelHealthPanel />}

        {activeTab === 'history' && (
          <div style={cardStyle}>
            <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', marginBottom: '16px' }}>
              <input
                type="text"
                value={historyProviderFilter}
                onChange={(e) => setHistoryProviderFilter(e.target.value)}
                placeholder="Filter by provider ID..."
                style={{
                  padding: '8px 12px',
                  borderRadius: '8px',
                  border: '1px solid var(--cx-border)',
                  backgroundColor: 'rgba(0,0,0,0.25)',
                  color: 'var(--cx-text)',
                  fontSize: '13px',
                }}
              />
              <select
                value={historyStatusFilter}
                onChange={(e) => setHistoryStatusFilter(e.target.value)}
                aria-label="Filter history by status"
                style={{
                  padding: '8px 12px',
                  borderRadius: '8px',
                  border: '1px solid var(--cx-border)',
                  backgroundColor: 'rgba(0,0,0,0.25)',
                  color: 'var(--cx-text)',
                  fontSize: '13px',
                }}
              >
                <option value="">All statuses</option>
                <option value="healthy">Healthy</option>
                <option value="degraded">Degraded</option>
                <option value="unhealthy">Unhealthy</option>
                <option value="unknown">Unknown</option>
              </select>
            </div>

            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid var(--cx-border)', color: 'var(--cx-text-3)', textAlign: 'left' }}>
                    <th style={{ padding: '10px 12px' }}>Provider Name</th>
                    <th style={{ padding: '10px 12px' }}>Provider ID</th>
                    <th style={{ padding: '10px 12px' }}>Status</th>
                    <th style={{ padding: '10px 12px' }}>Score</th>
                    <th style={{ padding: '10px 12px' }}>Latency</th>
                    <th style={{ padding: '10px 12px' }}>Checked At</th>
                    <th style={{ padding: '10px 12px' }}>Diagnostics / Errors</th>
                  </tr>
                </thead>
                <tbody>
                  {history.length === 0 ? (
                    <tr>
                      <td colSpan={7} style={{ padding: '32px', textAlign: 'center', color: 'var(--cx-text-3)' }}>
                        No historical LLM health check records found.
                      </td>
                    </tr>
                  ) : (
                    history.map((item, idx) => (
                      <tr key={item.id ?? `${item.provider_id}-${idx}`} style={{ borderBottom: '1px solid var(--cx-border)' }}>
                        <td style={{ padding: '12px', fontWeight: 600, color: 'var(--cx-text)' }}>
                          {item.display_name}
                        </td>
                        <td style={{ padding: '12px', fontFamily: 'monospace', color: 'var(--cx-text-3)' }}>
                          {item.provider_id}
                        </td>
                        <td style={{ padding: '12px' }}>
                          <StatusBadge status={item.status} />
                        </td>
                        <td style={{ padding: '12px', color: 'var(--cx-text)' }}>
                          {item.score !== null && item.score !== undefined ? item.score.toFixed(1) : '—'}
                        </td>
                        <td style={{ padding: '12px', color: 'var(--cx-text)' }}>
                          {item.latency_ms !== null && item.latency_ms !== undefined
                            ? `${item.latency_ms.toFixed(1)} ms`
                            : '—'}
                        </td>
                        <td style={{ padding: '12px', fontSize: '12px', color: 'var(--cx-text-3)' }}>
                          {formatDate(item.checked_at)}
                        </td>
                        <td style={{ padding: '12px', fontSize: '12px', color: 'var(--cx-text-3)' }}>
                          {item.errors.length > 0 ? item.errors.join('; ') : 'No errors'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* TAB 3: Provider Configuration & Readiness */}
        {activeTab === 'readiness' && (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))',
              gap: '20px',
              alignItems: 'start',
            }}
          >
            {/* LEFT PANEL: Provider Readiness Evaluation */}
            <div style={cardStyle}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px' }}>
                <ShieldCheck size={18} style={{ color: 'var(--cx-accent)' }} />
                <h2 style={{ margin: 0, fontSize: '16px', fontWeight: 700, color: 'var(--cx-text)' }}>
                  Provider Readiness Evaluation
                </h2>
              </div>

              {providers.length === 0 ? (
                <div style={{ padding: '24px 0', textAlign: 'center', fontSize: '13px', color: 'var(--cx-text-3)' }}>
                  No registered LLM providers available. Click &quot;Run Health Check&quot; to evaluate providers.
                </div>
              ) : (
                readinessProvider && (() => {
                  return (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                      <div>
                        <label
                          htmlFor="readiness-provider-select"
                          style={{ display: 'block', fontSize: '12px', color: 'var(--cx-text-3)', marginBottom: '6px' }}
                        >
                          Target LLM Provider
                        </label>
                        <select
                          id="readiness-provider-select"
                          value={readinessProvider.provider_id}
                          onChange={(e) => {
                            setReadinessProviderId(e.target.value)
                            setEvaluatedReadiness(null)
                          }}
                          style={{
                            width: '100%',
                            padding: '9px 12px',
                            borderRadius: '8px',
                            border: '1px solid var(--cx-border)',
                            backgroundColor: 'rgba(0,0,0,0.25)',
                            color: 'var(--cx-text)',
                            fontSize: '13px',
                          }}
                        >
                          {providers.map((p) => (
                            <option key={p.provider_id} value={p.provider_id}>
                              {p.display_name} ({p.provider_id})
                            </option>
                          ))}
                        </select>
                      </div>

                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', fontSize: '13px' }}>
                        <span style={{ color: 'var(--cx-text-3)' }}>Configuration Status</span>
                        <span style={{ textAlign: 'right', color: 'var(--cx-text)', fontWeight: 600 }}>
                          {readinessProvider.configured ? 'Configured' : 'Missing Credentials'}
                        </span>
                        <span style={{ color: 'var(--cx-text-3)' }}>Provider Enabled</span>
                        <span style={{ textAlign: 'right', color: 'var(--cx-text)', fontWeight: 600 }}>
                          {readinessProvider.enabled ? 'Enabled' : 'Disabled'}
                        </span>
                        <span style={{ color: 'var(--cx-text-3)' }}>Authentication Status</span>
                        <span style={{ textAlign: 'right', color: 'var(--cx-text)', fontWeight: 600 }}>
                          {readinessProvider.configured ? 'Credentials Present' : 'Missing Credentials'}
                        </span>
                        <span style={{ color: 'var(--cx-text-3)' }}>API Endpoint Config</span>
                        <span style={{ textAlign: 'right', color: 'var(--cx-text-3)' }}>
                          Not exposed by API
                        </span>
                        <span style={{ color: 'var(--cx-text-3)' }}>Latest Health Check</span>
                        <span style={{ textAlign: 'right', color: 'var(--cx-text-3)', fontSize: '12px' }}>
                          {formatDate(readinessProvider.checked_at)}
                        </span>
                      </div>

                      <button
                        type="button"
                        onClick={() => void handleEvaluateReadiness()}
                        disabled={evaluatingReadiness}
                        style={{
                          marginTop: '4px',
                          padding: '9px 14px',
                          borderRadius: '8px',
                          border: 'none',
                          backgroundColor: 'var(--cx-accent, #10b981)',
                          color: '#04120c',
                          fontSize: '13px',
                          fontWeight: 700,
                          cursor: evaluatingReadiness ? 'wait' : 'pointer',
                        }}
                      >
                        {evaluatingReadiness ? 'Evaluating...' : 'Evaluate Provider Readiness'}
                      </button>
                    </div>
                  )
                })()
              )}
            </div>

            {/* RIGHT PANEL: Readiness Evaluation */}
            <div style={cardStyle}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '16px' }}>
                <h2 style={{ margin: 0, fontSize: '16px', fontWeight: 700, color: 'var(--cx-text)' }}>
                  Readiness Evaluation
                </h2>
                {evaluatedReadiness && <StatusBadge status={evaluatedReadiness.status} />}
              </div>

              {!evaluatedReadiness ? (
                <div style={{ padding: '24px 0', textAlign: 'center', fontSize: '13px', color: 'var(--cx-text-3)' }}>
                  Select Evaluate Provider Readiness to check this provider.
                </div>
              ) : (() => {
                const target = evaluatedReadiness
                const st = (target.status || 'unknown').toLowerCase()
                const decision =
                  st === 'unknown' || target.check_results.length === 0
                    ? { label: 'UNKNOWN', color: 'var(--cx-text-3)', bg: 'rgba(156,163,175,0.12)' }
                    : !target.enabled || !target.configured || st === 'unhealthy'
                      ? { label: 'NOT READY', color: '#f87171', bg: 'rgba(239,68,68,0.12)' }
                      : st === 'degraded'
                        ? { label: 'DEGRADED', color: '#fbbf24', bg: 'rgba(245,158,11,0.12)' }
                        : { label: 'READY', color: '#34d399', bg: 'rgba(16,185,129,0.12)' }

                const getCheck = (name: string) =>
                  target.check_results.find((c) => c.check_name === name)
                const rows = [
                  {
                    label: 'Configuration Check',
                    status: target.enabled ? 'passed' : 'failed',
                    detail: target.enabled ? 'Provider is enabled.' : 'Provider is disabled.',
                  },
                  {
                    label: 'Authentication Check',
                    status: target.configured ? 'passed' : 'failed',
                    detail: target.configured ? 'Credentials are configured.' : 'Missing credentials.',
                  },
                  {
                    label: 'Connectivity Check',
                    status: getCheck('connectivity')?.status ?? 'unknown',
                    detail: getCheck('connectivity')?.error || getCheck('connectivity')?.message || 'No connectivity check recorded.',
                  },
                  {
                    label: 'Model Availability Check',
                    status: getCheck('models')?.status ?? 'unknown',
                    detail: getCheck('models')?.error || getCheck('models')?.message || 'No model listing check recorded.',
                  },
                  {
                    label: 'Operational Health Check',
                    status: st,
                    detail:
                      target.errors.length > 0
                        ? target.errors.join('; ')
                        : `Health score: ${target.score !== null ? target.score.toFixed(1) : '—'}`,
                  },
                ]

                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    <div
                      style={{
                        padding: '14px 16px',
                        borderRadius: '10px',
                        backgroundColor: decision.bg,
                        color: decision.color,
                        fontWeight: 700,
                        fontSize: '15px',
                        letterSpacing: '0.03em',
                      }}
                    >
                      Overall Provider Readiness: {decision.label}
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--cx-text-3)' }}>
                      Latest evaluation: {formatDate(target.checked_at)}
                    </div>
                    {rows.map((r) => (
                      <div
                        key={r.label}
                        style={{
                          padding: '10px 12px',
                          borderRadius: '8px',
                          border: '1px solid var(--cx-border)',
                          backgroundColor: 'rgba(255,255,255,0.02)',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px', fontWeight: 600 }}>
                          <span style={{ color: 'var(--cx-text)' }}>{r.label}</span>
                          <span style={{ textTransform: 'uppercase', fontSize: '11px', color: 'var(--cx-text-3)' }}>
                            {r.status}
                          </span>
                        </div>
                        <div style={{ marginTop: '4px', fontSize: '12px', color: 'var(--cx-text-3)' }}>
                          {r.detail}
                        </div>
                      </div>
                    ))}
                  </div>
                )
              })()}
            </div>
          </div>
        )}

        {/* Diagnostics Modal */}
        {selectedProvider && (
          <div
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 50,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: 'rgba(0,0,0,0.72)',
              padding: '16px',
            }}
          >
            <div
              style={{
                ...cardStyle,
                width: '100%',
                maxWidth: '640px',
                maxHeight: '85vh',
                overflowY: 'auto',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: '18px', fontWeight: 700, color: 'var(--cx-text)' }}>
                    {selectedProvider.display_name} Diagnostics
                  </h2>
                  <div style={{ fontSize: '12px', fontFamily: 'monospace', color: 'var(--cx-text-3)' }}>
                    {selectedProvider.provider_id}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedProvider(null)}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: 'var(--cx-text-3)',
                    cursor: 'pointer',
                  }}
                >
                  <X size={20} />
                </button>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {selectedProvider.check_results.length === 0 ? (
                  <p style={{ fontSize: '13px', color: 'var(--cx-text-3)' }}>
                    No individual check results recorded.
                  </p>
                ) : (
                  selectedProvider.check_results.map((chk, idx) => (
                    <div
                      key={`${chk.check_name}-${idx}`}
                      style={{
                        padding: '12px',
                        borderRadius: '10px',
                        border: '1px solid var(--cx-border)',
                        backgroundColor: 'rgba(255,255,255,0.03)',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px', fontWeight: 600 }}>
                        <span style={{ textTransform: 'capitalize', color: 'var(--cx-text)' }}>{chk.check_name}</span>
                        <span style={{ textTransform: 'uppercase', fontSize: '11px', color: 'var(--cx-text-3)' }}>
                          {chk.status}
                        </span>
                      </div>
                      {chk.message && (
                        <div style={{ marginTop: '4px', fontSize: '12px', color: 'var(--cx-text-3)' }}>
                          {chk.message}
                        </div>
                      )}
                      {chk.error && (
                        <div style={{ marginTop: '4px', fontSize: '12px', color: '#fca5a5' }}>
                          {chk.error}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </DashboardLayout>
  )
}
