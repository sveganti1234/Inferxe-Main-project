import { useState, useEffect, useMemo } from 'react'
import {
  Activity,
  Cpu,
  RefreshCw,
  AlertTriangle,
  AlertCircle,
  CheckCircle2,
  Clock,
  Thermometer,
  Gauge,
  X,
  Play,
  Info,
  ShieldCheck,
  Search,
  Filter,
  Check,
} from 'lucide-react'
import { DashboardLayout } from '../../components/dashboard/DashboardLayout'
import { usePageMeta } from '../../lib/hooks'
import { fetchAdminGpuListings } from '../../lib/adminNotificationService'
import {
  fetchFleetHealth,
  fetchGpuHealthReport,
  triggerGpuHealthCheck,
  fetchGpuCapacityOverrides,
  updateGpuCapacityStatus,
  type GpuCapacityStatus,
  checkGpuReadiness,
  fetchHealthAuditHistory,
  type FleetHealthSummary,
  type HealthReport,
  type HealthAuditRecord,
  type ReadinessResult,
  type GpuHealthStatus,
  type CheckStatus,
} from '../../lib/gpuHealthApi'

export default function GpuHealthDashboard() {
  usePageMeta(
    'GPU Health & Diagnostic Engine · Inferxe Admin',
    'Real-time GPU health diagnostics, 7-point capability check breakdown, fleet health telemetry, and audit history logs.',
  )

  // Top level state
  const [fleetSummary, setFleetSummary] = useState<FleetHealthSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Active tab: 'fleet' | 'history' | 'readiness' | 'capacity'
  const [activeTab, setActiveTab] = useState<'fleet' | 'history' | 'readiness' | 'capacity'>('fleet')
  const [capacityOverrides, setCapacityOverrides] = useState<Record<string, 'Available' | 'Paused' | 'Maintenance'>>({})
  const [capacityVersions, setCapacityVersions] = useState<Record<string, number>>({})
  const [listingStatuses, setListingStatuses] = useState<Record<string, 'available' | 'paused' | 'maintenance'>>({})
  const [capacityUpdatingId, setCapacityUpdatingId] = useState<string | null>(null)
  const [capacityNotice, setCapacityNotice] = useState<string | null>(null)

  // Search & Filters for Fleet
  const [searchQuery, setSearchQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | GpuHealthStatus>('all')

  // Diagnostic Detail Modal
  const [selectedGpuId, setSelectedGpuId] = useState<string | null>(null)
  const [reportModalOpen, setReportModalOpen] = useState(false)
  const [activeReport, setActiveReport] = useState<HealthReport | null>(null)
  const [loadingReport, setLoadingReport] = useState(false)
  const [reportError, setReportError] = useState<string | null>(null)
  const [triggeringCheck, setTriggeringCheck] = useState(false)

  // Audit History state
  const [historyRecords, setHistoryRecords] = useState<HealthAuditRecord[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [historyFilterGpu, setHistoryFilterGpu] = useState<string>('all')
  const [historyFilterStatus, setHistoryFilterStatus] = useState<string>('all')

  // Readiness Sandbox State
  const [readinessGpuId, setReadinessGpuId] = useState<string>('')
  const [minVramGb, setMinVramGb] = useState<number>(2)
  const [minComputeCap, setMinComputeCap] = useState<string>('')
  const [requiredCuda, setRequiredCuda] = useState<string>('12.0')
  const [maxTemp, setMaxTemp] = useState<number>(85)
  const [readinessResult, setReadinessResult] = useState<ReadinessResult | null>(null)
  const [readinessError, setReadinessError] = useState<string | null>(null)
  const [testingReadiness, setTestingReadiness] = useState(false)

  // Load Fleet Data
  const loadFleet = async (isManual = false) => {
    if (isManual) setRefreshing(true)
    else setLoading(true)
    setError(null)
    try {
      const [data, overrides, adminListingsRes] = await Promise.all([
        fetchFleetHealth(),
        fetchGpuCapacityOverrides().catch(() => []),
        fetchAdminGpuListings().catch(() => ({ listings: [] })),
      ])
      setFleetSummary(data)
      if (adminListingsRes && 'listings' in adminListingsRes && Array.isArray(adminListingsRes.listings)) {
        const nextListingMap: Record<string, 'available' | 'paused' | 'maintenance'> = {}
        for (const l of adminListingsRes.listings) {
          const st = String(l.status || '').toLowerCase()
          if (st === 'available' || st === 'paused' || st === 'maintenance') {
            nextListingMap[l.id] = st
          }
        }
        setListingStatuses(nextListingMap)
      }
      if (Array.isArray(overrides) && overrides.length > 0) {
        const nextMap: Record<string, 'Available' | 'Paused' | 'Maintenance'> = {}
        const nextVers: Record<string, number> = {}
        for (const o of overrides) {
          const st = String(o.status || '').toLowerCase()
          if (st === 'paused') nextMap[o.gpu_id] = 'Paused'
          else if (st === 'maintenance') nextMap[o.gpu_id] = 'Maintenance'
          else if (st === 'available') nextMap[o.gpu_id] = 'Available'
          if (typeof o.version === 'number') nextVers[o.gpu_id] = o.version
        }
        setCapacityOverrides((prev) => ({ ...prev, ...nextMap }))
        setCapacityVersions((prev) => ({ ...prev, ...nextVers }))
      }
      if (data?.gpus && data.gpus.length > 0) {
        const stillExists = data.gpus.some((g) => g.gpu_id === readinessGpuId)
        if (!readinessGpuId || !stillExists) {
          setReadinessGpuId(data.gpus[0].gpu_id)
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch fleet health telemetry')
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }

  // Load History Data
  const loadHistory = async () => {
    setHistoryLoading(true)
    setHistoryError(null)
    try {
      const data = await fetchHealthAuditHistory({
        gpu_id: historyFilterGpu !== 'all' ? historyFilterGpu : undefined,
        status: historyFilterStatus !== 'all' ? historyFilterStatus : undefined,
        limit: 50,
      })
      setHistoryRecords(data.records)
      if (data.error) {
        setHistoryError(`Database history warning: ${data.error}`)
      }
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : 'Failed to load health audit history')
    } finally {
      setHistoryLoading(false)
    }
  }

  useEffect(() => {
    void loadFleet()
  }, [])

  useEffect(() => {
    if (activeTab === 'history') {
      void loadHistory()
    }
  }, [activeTab, historyFilterGpu, historyFilterStatus])

  // Open Diagnostic Report Modal
  const handleOpenReport = async (gpuId: string) => {
    setSelectedGpuId(gpuId)
    setReportModalOpen(true)
    setLoadingReport(true)
    setReportError(null)
    setActiveReport(null)
    try {
      const report = await fetchGpuHealthReport(gpuId)
      setActiveReport(report)
    } catch (err) {
      setReportError(err instanceof Error ? err.message : 'Failed to load GPU diagnostic report')
    } finally {
      setLoadingReport(false)
    }
  }

  // Run On-demand diagnostic check
  const handleTriggerCheck = async (gpuId: string) => {
    setTriggeringCheck(true)
    setReportError(null)
    try {
      const report = await triggerGpuHealthCheck(gpuId)
      setActiveReport(report)
      // refresh fleet list in background
      void loadFleet(true)
    } catch (err) {
      setReportError(err instanceof Error ? err.message : 'Failed to trigger GPU diagnostic check')
    } finally {
      setTriggeringCheck(false)
    }
  }

  // Run Readiness evaluation
  const handleTestReadiness = async () => {
    if (!readinessGpuId) return
    setTestingReadiness(true)
    setReadinessError(null)
    try {
      const res = await checkGpuReadiness(readinessGpuId, {
        min_vram_mb: minVramGb * 1024,
        min_compute_cap: minComputeCap || undefined,
        required_cuda_ver: requiredCuda || undefined,
        max_temp_c: maxTemp,
      })
      setReadinessResult(res)
    } catch (err) {
      setReadinessError(err instanceof Error ? err.message : 'Failed to evaluate deployment readiness')
    } finally {
      setTestingReadiness(false)
    }
  }

  // Filtered GPUs for Fleet Table (matches backend fleetSummary.summary counts)
  const filteredGpus = useMemo(() => {
    const list = fleetSummary?.gpus || []
    return list.filter((gpu) => {
      const matchesSearch =
        gpu.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        gpu.gpu_id.toLowerCase().includes(searchQuery.toLowerCase()) ||
        gpu.vendor.toLowerCase().includes(searchQuery.toLowerCase())
      const matchesStatus =
        statusFilter === 'all' ||
        (statusFilter === 'critical'
          ? gpu.health_status === 'critical' || gpu.health_status === 'unavailable' || gpu.health_status === 'unknown'
          : gpu.health_status === statusFilter)
      return matchesSearch && matchesStatus
    })
  }, [fleetSummary, searchQuery, statusFilter])

  // Helper status badge styles
  const getStatusBadge = (status: GpuHealthStatus | CheckStatus | string) => {
    const normalized = String(status).toLowerCase()
    switch (normalized) {
      case 'healthy':
      case 'passed':
        return {
          bg: 'rgba(16, 185, 129, 0.15)',
          text: 'var(--cx-accent)',
          border: 'rgba(16, 185, 129, 0.3)',
          icon: <CheckCircle2 size={13} />,
          label: normalized === 'passed' ? 'Passed' : 'Healthy',
        }
      case 'warning':
        return {
          bg: 'rgba(245, 158, 11, 0.15)',
          text: 'var(--cx-warn)',
          border: 'rgba(245, 158, 11, 0.3)',
          icon: <AlertTriangle size={13} />,
          label: 'Warning',
        }
      case 'critical':
      case 'failed':
      case 'unavailable':
        return {
          bg: 'rgba(239, 68, 68, 0.15)',
          text: 'var(--cx-danger)',
          border: 'rgba(239, 68, 68, 0.3)',
          icon: <AlertCircle size={13} />,
          label: normalized === 'failed' ? 'Failed' : normalized === 'unavailable' ? 'Unavailable' : 'Critical',
        }
      case 'unsupported':
        return {
          bg: 'rgba(156, 163, 175, 0.15)',
          text: 'var(--cx-text-3)',
          border: 'rgba(156, 163, 175, 0.3)',
          icon: <Info size={13} />,
          label: 'Unsupported',
        }
      default:
        return {
          bg: 'rgba(107, 114, 128, 0.15)',
          text: 'var(--cx-text-3)',
          border: 'rgba(107, 114, 128, 0.3)',
          icon: <Info size={13} />,
          label: String(status),
        }
    }
  }

  // Calculate Fleet Score Average
  const averageHealthScore = useMemo(() => {
    const scored = (fleetSummary?.gpus || []).filter((g) => typeof g.health_score === 'number')
    if (!scored.length) return null
    const sum = scored.reduce((acc, g) => acc + (g.health_score ?? 0), 0)
    return Math.round((sum / scored.length) * 10) / 10
  }, [fleetSummary])

  return (
    <DashboardLayout
      pageTitle="GPU Health & Diagnostic Engine"
      breadcrumb={[]}
    >
      <div style={{ maxWidth: '1440px', margin: '0 auto', width: '100%', paddingBottom: '48px' }}>
        {/* ── Top Header Bar ── */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '16px',
            marginBottom: '28px',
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
              <h1 style={{ fontSize: '24px', fontWeight: '700', color: 'var(--cx-text)', margin: 0, letterSpacing: '-0.02em' }}>
                GPU Health & Diagnostic Engine
              </h1>
            </div>
            <p style={{ fontSize: '14px', color: 'var(--cx-text-3)', margin: 0 }}>
              Autonomous 7-point capability diagnostics, deployment readiness verification, and fleet-wide telemetry.
            </p>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <button
              onClick={() => loadFleet(true)}
              disabled={refreshing || loading}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
                padding: '9px 16px',
                backgroundColor: 'var(--cx-border)',
                color: 'var(--cx-accent)',
                border: '1px solid rgba(16, 185, 129, 0.3)',
                borderRadius: '8px',
                fontSize: '13px',
                fontWeight: '600',
                cursor: refreshing ? 'not-allowed' : 'pointer',
                transition: 'all 0.15s ease',
              }}
            >
              <RefreshCw size={15} className={refreshing ? 'animate-spin' : ''} />
              <span>{refreshing ? 'Scanning Fleet...' : 'Refresh Fleet'}</span>
            </button>
          </div>
        </div>

        {/* ── Error Banner if any ── */}
        {error && (
          <div
            style={{
              padding: '12px 16px',
              backgroundColor: 'rgba(239, 68, 68, 0.12)',
              border: '1px solid rgba(239, 68, 68, 0.3)',
              borderRadius: '8px',
              color: 'var(--cx-danger)',
              fontSize: '13px',
              marginBottom: '20px',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
            }}
          >
            <AlertCircle size={16} />
            <span>{error}</span>
          </div>
        )}

        {/* ── Mock Mode Notice Banner ── */}
        {!loading && fleetSummary?.gpus?.some((g) => g.source === 'mock') && (
          <div
            style={{
              padding: '10px 16px',
              backgroundColor: 'rgba(245, 158, 11, 0.1)',
              border: '1px solid rgba(245, 158, 11, 0.3)',
              borderRadius: '8px',
              color: 'var(--cx-warn)',
              fontSize: '13px',
              marginBottom: '20px',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
            }}
          >
            <Info size={16} />
            <span>
              <strong>Mock Telemetry Active:</strong> No live GPU provider responded; displaying clearly labeled mock data (<code>source: mock</code>) for testing.
            </span>
          </div>
        )}

        {/* ── Fleet KPI Cards ── */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
            gap: '16px',
            marginBottom: '28px',
          }}
        >
          {/* Total GPUs */}
          <div
            style={{
              backgroundColor: 'var(--cx-card-a, var(--cx-panel))',
              border: '1px solid var(--cx-border)',
              borderRadius: '12px',
              padding: '20px',
              boxShadow: '0 4px 12px rgba(0, 0, 0, 0.2)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
              <span style={{ fontSize: '13px', fontWeight: '500', color: 'var(--cx-text-3)' }}>Total GPUs Monitored</span>
              <Cpu size={18} color="#9CA3AF" />
            </div>
            <div style={{ fontSize: '28px', fontWeight: '700', color: 'var(--cx-text)' }}>
              {loading ? '...' : fleetSummary?.total_gpus ?? 0}
            </div>
            <div style={{ fontSize: '12px', color: 'var(--cx-accent)', marginTop: '4px', display: 'flex', alignItems: 'center', gap: '4px' }}>
              <Check size={12} /> {fleetSummary?.gpus?.some((g) => g.source === 'mock') ? 'Mock collector active' : 'Live telemetry connected'}
            </div>
          </div>

          {/* Healthy GPUs */}
          <div
            style={{
              backgroundColor: 'var(--cx-card-a, var(--cx-panel))',
              border: '1px solid rgba(16, 185, 129, 0.25)',
              borderRadius: '12px',
              padding: '20px',
              boxShadow: '0 4px 12px rgba(0, 0, 0, 0.2)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
              <span style={{ fontSize: '13px', fontWeight: '500', color: 'var(--cx-text-3)' }}>Healthy Nodes</span>
              <CheckCircle2 size={18} color="#10B981" />
            </div>
            <div style={{ fontSize: '28px', fontWeight: '700', color: 'var(--cx-accent)' }}>
              {loading ? '...' : fleetSummary?.healthy_gpus ?? 0}
            </div>
            <div style={{ fontSize: '12px', color: 'var(--cx-text-3)', marginTop: '4px' }}>
              {fleetSummary?.total_gpus
                ? `${Math.round(((fleetSummary.healthy_gpus || 0) / fleetSummary.total_gpus) * 100)}% fleet operational`
                : 'No GPUs detected'}
            </div>
          </div>

          {/* Warning / Throttled */}
          <div
            style={{
              backgroundColor: 'var(--cx-card-a, var(--cx-panel))',
              border: '1px solid rgba(245, 158, 11, 0.25)',
              borderRadius: '12px',
              padding: '20px',
              boxShadow: '0 4px 12px rgba(0, 0, 0, 0.2)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
              <span style={{ fontSize: '13px', fontWeight: '500', color: 'var(--cx-text-3)' }}>Degraded / Warning</span>
              <AlertTriangle size={18} color="#F59E0B" />
            </div>
            <div style={{ fontSize: '28px', fontWeight: '700', color: 'var(--cx-warn)' }}>
              {loading ? '...' : fleetSummary?.warning_gpus ?? 0}
            </div>
            <div style={{ fontSize: '12px', color: 'var(--cx-text-3)', marginTop: '4px' }}>
              Thermal or memory threshold alerts
            </div>
          </div>

          {/* Critical / Offline */}
          <div
            style={{
              backgroundColor: 'var(--cx-card-a, var(--cx-panel))',
              border: '1px solid rgba(239, 68, 68, 0.25)',
              borderRadius: '12px',
              padding: '20px',
              boxShadow: '0 4px 12px rgba(0, 0, 0, 0.2)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
              <span style={{ fontSize: '13px', fontWeight: '500', color: 'var(--cx-text-3)' }}>Critical / Offline</span>
              <AlertCircle size={18} color="#EF4444" />
            </div>
            <div style={{ fontSize: '28px', fontWeight: '700', color: 'var(--cx-danger)' }}>
              {loading ? '...' : (fleetSummary?.critical_gpus ?? 0) + (fleetSummary?.offline_gpus ?? 0)}
            </div>
            <div style={{ fontSize: '12px', color: 'var(--cx-text-3)', marginTop: '4px' }}>
              Require immediate hardware attention
            </div>
          </div>

          {/* Fleet Health Score */}
          <div
            style={{
              backgroundColor: 'var(--cx-card-a, var(--cx-panel))',
              border: '1px solid var(--cx-border)',
              borderRadius: '12px',
              padding: '20px',
              boxShadow: '0 4px 12px rgba(0, 0, 0, 0.2)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
              <span style={{ fontSize: '13px', fontWeight: '500', color: 'var(--cx-text-3)' }}>Fleet Score Average</span>
              <Gauge size={18} color="#10B981" />
            </div>
            <div style={{ fontSize: '28px', fontWeight: '700', color: 'var(--cx-text)' }}>
              {loading ? '...' : averageHealthScore != null ? `${averageHealthScore}%` : 'N/A'}
            </div>
            <div
              style={{
                height: '6px',
                width: '100%',
                backgroundColor: 'var(--cx-surface)',
                borderRadius: '3px',
                marginTop: '10px',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  height: '100%',
                  width: `${averageHealthScore ?? 0}%`,
                  backgroundColor: (averageHealthScore ?? 0) > 90 ? 'var(--cx-accent)' : (averageHealthScore ?? 0) > 75 ? 'var(--cx-warn)' : 'var(--cx-danger)',
                  borderRadius: '3px',
                  transition: 'width 0.3s ease',
                }}
              />
            </div>
          </div>
        </div>

        {/* ── Sub-Navigation Tabs ── */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            borderBottom: '1px solid var(--cx-border)',
            marginBottom: '24px',
            paddingBottom: '2px',
          }}
        >
          <button
            onClick={() => setActiveTab('fleet')}
            style={{
              padding: '10px 18px',
              background: 'none',
              border: 'none',
              borderBottom: activeTab === 'fleet' ? '2px solid var(--cx-accent)' : '2px solid transparent',
              color: activeTab === 'fleet' ? 'var(--cx-accent)' : 'var(--cx-text-3)',
              fontWeight: activeTab === 'fleet' ? '600' : '500',
              fontSize: '14px',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
            }}
          >
            <Cpu size={16} />
            <span>Fleet Health & Diagnostics</span>
          </button>

          <button
            onClick={() => setActiveTab('history')}
            style={{
              padding: '10px 18px',
              background: 'none',
              border: 'none',
              borderBottom: activeTab === 'history' ? '2px solid var(--cx-accent)' : '2px solid transparent',
              color: activeTab === 'history' ? 'var(--cx-accent)' : 'var(--cx-text-3)',
              fontWeight: activeTab === 'history' ? '600' : '500',
              fontSize: '14px',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
            }}
          >
            <Clock size={16} />
            <span>Health Audit History</span>
          </button>

          <button
            onClick={() => setActiveTab('readiness')}
            style={{
              padding: '10px 18px',
              background: 'none',
              border: 'none',
              borderBottom: activeTab === 'readiness' ? '2px solid var(--cx-accent)' : '2px solid transparent',
              color: activeTab === 'readiness' ? 'var(--cx-accent)' : 'var(--cx-text-3)',
              fontWeight: activeTab === 'readiness' ? '600' : '500',
              fontSize: '14px',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
            }}
          >
            <ShieldCheck size={16} />
            <span>Deployment Readiness Sandbox</span>
          </button>

          <button
            onClick={() => setActiveTab('capacity')}
            style={{
              padding: '10px 18px',
              background: 'none',
              border: 'none',
              borderBottom: activeTab === 'capacity' ? '2px solid var(--cx-accent)' : '2px solid transparent',
              color: activeTab === 'capacity' ? 'var(--cx-accent)' : 'var(--cx-text-3)',
              fontWeight: activeTab === 'capacity' ? '600' : '500',
              fontSize: '14px',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
            }}
          >
            <Cpu size={16} />
            <span>Capacity &amp; Health</span>
          </button>
        </div>

        {/* ════════════════ TAB 1: FLEET OVERVIEW & DIAGNOSTICS ════════════════ */}
        {activeTab === 'fleet' && (
          <div>
            {/* Search and Filters toolbar */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '12px',
                marginBottom: '16px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flex: '1', maxWidth: '420px' }}>
                <div
                  style={{
                    position: 'relative',
                    width: '100%',
                    display: 'flex',
                    alignItems: 'center',
                  }}
                >
                  <Search size={15} style={{ position: 'absolute', left: '12px', color: 'var(--cx-text-4)' }} />
                  <input
                    type="text"
                    placeholder="Search GPU ID, Model name, or Vendor..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    style={{
                      width: '100%',
                      padding: '9px 12px 9px 36px',
                      backgroundColor: 'var(--cx-card-a, var(--cx-panel))',
                      border: '1px solid var(--cx-border)',
                      borderRadius: '8px',
                      color: 'var(--cx-text)',
                      fontSize: '13px',
                      outline: 'none',
                    }}
                  />
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <Filter size={15} color="#9CA3AF" />
                <span style={{ fontSize: '13px', color: 'var(--cx-text-3)' }}>Filter Status:</span>
                <select
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value as any)}
                  style={{
                    padding: '8px 12px',
                    backgroundColor: 'var(--cx-card-a, var(--cx-panel))',
                    border: '1px solid var(--cx-border)',
                    borderRadius: '8px',
                    color: 'var(--cx-text)',
                    fontSize: '13px',
                    outline: 'none',
                    cursor: 'pointer',
                  }}
                >
                  <option value="all">All Statuses</option>
                  <option value="healthy">Healthy Only</option>
                  <option value="warning">Warning / Throttled</option>
                  <option value="critical">Critical / Offline</option>
                </select>
              </div>
            </div>

            {/* Fleet GPU Table */}
            <div
              style={{
                backgroundColor: 'var(--cx-card-a, var(--cx-panel))',
                border: '1px solid var(--cx-border)',
                borderRadius: '12px',
                overflow: 'hidden',
                boxShadow: '0 4px 16px rgba(0, 0, 0, 0.2)',
              }}
            >
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '13px' }}>
                  <thead>
                    <tr style={{ borderBottom: '1px solid var(--cx-border)', color: 'var(--cx-text-3)', backgroundColor: 'var(--cx-surface)' }}>
                      <th style={{ padding: '14px 18px', fontWeight: '600' }}>GPU ID & Model</th>
                      <th style={{ padding: '14px 18px', fontWeight: '600' }}>Vendor</th>
                      <th style={{ padding: '14px 18px', fontWeight: '600' }}>Health Status</th>
                      <th style={{ padding: '14px 18px', fontWeight: '600' }}>Health Score</th>
                      <th style={{ padding: '14px 18px', fontWeight: '600' }}>Temperature</th>
                      <th style={{ padding: '14px 18px', fontWeight: '600' }}>VRAM Utilization</th>
                      <th style={{ padding: '14px 18px', fontWeight: '600' }}>Compute Load</th>
                      <th style={{ padding: '14px 18px', fontWeight: '600', textAlign: 'right' }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {loading ? (
                      <tr>
                        <td colSpan={8} style={{ padding: '36px', textAlign: 'center', color: 'var(--cx-text-3)' }}>
                          <RefreshCw size={20} className="animate-spin" style={{ margin: '0 auto 8px', display: 'block' }} />
                          Scanning GPU hardware devices...
                        </td>
                      </tr>
                    ) : filteredGpus.length === 0 ? (
                      <tr>
                        <td colSpan={8} style={{ padding: '36px', textAlign: 'center', color: 'var(--cx-text-3)' }}>
                          No GPUs match your current search criteria.
                        </td>
                      </tr>
                    ) : (
                      filteredGpus.map((gpu) => {
                        const badge = getStatusBadge(gpu.health_status)
                        const memPct = gpu.memory_utilization_pct
                        const vramUsedGb = gpu.memory_used_mb != null ? (gpu.memory_used_mb / 1024).toFixed(1) : null
                        const vramTotalGb = gpu.memory_total_mb != null ? (gpu.memory_total_mb / 1024).toFixed(1) : null
                        const scoreVal = gpu.health_score ?? 0

                        return (
                          <tr
                            key={gpu.gpu_id}
                            style={{
                              borderBottom: '1px solid var(--cx-border)',
                              transition: 'background-color 0.15s ease',
                            }}
                            className="gh-row"
                          >
                            {/* GPU ID & Name */}
                            <td style={{ padding: '14px 18px' }}>
                              <div style={{ fontWeight: '600', color: 'var(--cx-text)' }}>{gpu.name}</div>
                              <div style={{ fontSize: '11px', color: 'var(--cx-text-3)', fontFamily: 'monospace' }}>
                                {gpu.gpu_id} · {gpu.source}
                              </div>
                            </td>

                            {/* Vendor */}
                            <td style={{ padding: '14px 18px' }}>
                              <span
                                style={{
                                  display: 'inline-block',
                                  padding: '3px 8px',
                                  borderRadius: '4px',
                                  backgroundColor: 'var(--cx-surface)',
                                  color: 'var(--cx-text-2)',
                                  fontSize: '11px',
                                  textTransform: 'uppercase',
                                  letterSpacing: '0.04em',
                                  fontWeight: '600',
                                }}
                              >
                                {gpu.vendor}
                              </span>
                            </td>

                            {/* Health Status */}
                            <td style={{ padding: '14px 18px' }}>
                              <span
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '6px',
                                  padding: '4px 10px',
                                  borderRadius: '9999px',
                                  backgroundColor: badge.bg,
                                  color: badge.text,
                                  border: `1px solid ${badge.border}`,
                                  fontSize: '12px',
                                  fontWeight: '600',
                                }}
                              >
                                {badge.icon}
                                <span>{badge.label}</span>
                              </span>
                            </td>

                            {/* Health Score */}
                            <td style={{ padding: '14px 18px' }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <span style={{ fontWeight: '600', color: 'var(--cx-text)' }}>
                                  {gpu.health_score != null ? `${gpu.health_score}%` : 'N/A'}
                                </span>
                                <div
                                  style={{
                                    width: '60px',
                                    height: '5px',
                                    backgroundColor: 'var(--cx-surface)',
                                    borderRadius: '3px',
                                    overflow: 'hidden',
                                  }}
                                >
                                  <div
                                    style={{
                                      width: `${scoreVal}%`,
                                      height: '100%',
                                      backgroundColor: scoreVal > 90 ? 'var(--cx-accent)' : scoreVal > 75 ? 'var(--cx-warn)' : 'var(--cx-danger)',
                                    }}
                                  />
                                </div>
                              </div>
                            </td>

                            {/* Temperature */}
                            <td style={{ padding: '14px 18px' }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                <Thermometer
                                  size={14}
                                  color={(gpu.temperature_c ?? 0) > 80 ? 'var(--cx-danger)' : (gpu.temperature_c ?? 0) > 70 ? 'var(--cx-warn)' : 'var(--cx-accent)'}
                                />
                                <span style={{ color: (gpu.temperature_c ?? 0) > 80 ? 'var(--cx-danger)' : 'var(--cx-text)' }}>
                                  {gpu.temperature_c != null ? `${gpu.temperature_c.toFixed(1)} °C` : 'N/A'}
                                </span>
                              </div>
                            </td>

                            {/* Memory */}
                            <td style={{ padding: '14px 18px' }}>
                              {vramTotalGb != null ? (
                                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                  <div style={{ minWidth: '82px', fontSize: '12px', color: 'var(--cx-text-2)' }}>
                                    {vramUsedGb ?? '?'} / {vramTotalGb} GB
                                  </div>
                                  <div
                                    style={{
                                      width: '70px',
                                      height: '5px',
                                      backgroundColor: 'var(--cx-surface)',
                                      borderRadius: '3px',
                                      overflow: 'hidden',
                                    }}
                                  >
                                    <div
                                      style={{
                                        width: `${memPct ?? 0}%`,
                                        height: '100%',
                                        backgroundColor: (memPct ?? 0) > 85 ? 'var(--cx-danger)' : (memPct ?? 0) > 70 ? 'var(--cx-warn)' : 'var(--cx-accent)',
                                      }}
                                    />
                                  </div>
                                  <span style={{ fontSize: '11px', color: 'var(--cx-text-3)' }}>
                                    {memPct != null ? `${memPct.toFixed(0)}%` : 'N/A'}
                                  </span>
                                </div>
                              ) : (
                                <span style={{ fontSize: '12px', color: 'var(--cx-text-3)' }}>N/A</span>
                              )}
                            </td>

                            {/* GPU Utilization */}
                            <td style={{ padding: '14px 18px' }}>
                              <span style={{ color: 'var(--cx-text)' }}>
                                {gpu.gpu_utilization_pct != null ? `${gpu.gpu_utilization_pct.toFixed(0)}%` : 'N/A'}
                              </span>
                            </td>

                            {/* Actions */}
                            <td style={{ padding: '14px 18px', textAlign: 'right' }}>
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '8px' }}>
                                <button
                                  onClick={() => handleOpenReport(gpu.gpu_id)}
                                  style={{
                                    padding: '6px 12px',
                                    backgroundColor: 'var(--cx-border)',
                                    border: '1px solid rgba(16, 185, 129, 0.3)',
                                    borderRadius: '6px',
                                    color: 'var(--cx-accent)',
                                    fontSize: '12px',
                                    fontWeight: '600',
                                    cursor: 'pointer',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '4px',
                                  }}
                                  title="View full 7-check breakdown"
                                >
                                  <Activity size={13} />
                                  <span>Diagnostics</span>
                                </button>
                              </div>
                            </td>
                          </tr>
                        )
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* ════════════════ TAB 2: HEALTH AUDIT HISTORY ════════════════ */}
        {activeTab === 'history' && (
          <div>
            {/* Filters toolbar for History */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '12px',
                marginBottom: '16px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                <span style={{ fontSize: '13px', color: 'var(--cx-text-3)' }}>Filter GPU:</span>
                <select
                  value={historyFilterGpu}
                  onChange={(e) => setHistoryFilterGpu(e.target.value)}
                  style={{
                    padding: '8px 12px',
                    backgroundColor: 'var(--cx-card-a, var(--cx-panel))',
                    border: '1px solid var(--cx-border)',
                    borderRadius: '8px',
                    color: 'var(--cx-text)',
                    fontSize: '13px',
                    outline: 'none',
                    cursor: 'pointer',
                  }}
                >
                  <option value="all">All GPUs</option>
                  {fleetSummary?.gpus?.map((g) => (
                    <option key={g.gpu_id} value={g.gpu_id}>
                      {g.name} ({g.gpu_id})
                    </option>
                  ))}
                </select>

                <span style={{ fontSize: '13px', color: 'var(--cx-text-3)', marginLeft: '8px' }}>Status:</span>
                <select
                  value={historyFilterStatus}
                  onChange={(e) => setHistoryFilterStatus(e.target.value)}
                  style={{
                    padding: '8px 12px',
                    backgroundColor: 'var(--cx-card-a, var(--cx-panel))',
                    border: '1px solid var(--cx-border)',
                    borderRadius: '8px',
                    color: 'var(--cx-text)',
                    fontSize: '13px',
                    outline: 'none',
                    cursor: 'pointer',
                  }}
                >
                  <option value="all">All Statuses</option>
                  <option value="healthy">Healthy</option>
                  <option value="warning">Warning</option>
                  <option value="critical">Critical</option>
                </select>
              </div>

              <button
                onClick={() => loadHistory()}
                disabled={historyLoading}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '8px 14px',
                  backgroundColor: 'var(--cx-border)',
                  color: 'var(--cx-accent)',
                  border: '1px solid rgba(16, 185, 129, 0.3)',
                  borderRadius: '6px',
                  fontSize: '12px',
                  fontWeight: '600',
                  cursor: 'pointer',
                }}
              >
                <RefreshCw size={13} className={historyLoading ? 'animate-spin' : ''} />
                <span>Refresh Log</span>
              </button>
            </div>

            {historyError && (
              <div
                style={{
                  padding: '12px 16px',
                  backgroundColor: 'rgba(239, 68, 68, 0.12)',
                  border: '1px solid rgba(239, 68, 68, 0.3)',
                  borderRadius: '8px',
                  color: 'var(--cx-danger)',
                  fontSize: '13px',
                  marginBottom: '16px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                }}
              >
                <AlertCircle size={16} />
                <span>{historyError}</span>
              </div>
            )}

            {/* Audit History Table */}
            <div
              style={{
                backgroundColor: 'var(--cx-card-a, var(--cx-panel))',
                border: '1px solid var(--cx-border)',
                borderRadius: '12px',
                overflow: 'hidden',
                boxShadow: '0 4px 16px rgba(0, 0, 0, 0.2)',
              }}
            >
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '13px' }}>
                  <thead>
                    <tr style={{ borderBottom: '1px solid var(--cx-border)', color: 'var(--cx-text-3)', backgroundColor: 'var(--cx-surface)' }}>
                      <th style={{ padding: '14px 18px', fontWeight: '600' }}>Timestamp</th>
                      <th style={{ padding: '14px 18px', fontWeight: '600' }}>GPU ID</th>
                      <th style={{ padding: '14px 18px', fontWeight: '600' }}>Status</th>
                      <th style={{ padding: '14px 18px', fontWeight: '600' }}>Health Score</th>
                      <th style={{ padding: '14px 18px', fontWeight: '600' }}>Temp</th>
                      <th style={{ padding: '14px 18px', fontWeight: '600' }}>VRAM %</th>
                      <th style={{ padding: '14px 18px', fontWeight: '600' }}>Load %</th>
                      <th style={{ padding: '14px 18px', fontWeight: '600' }}>Checks Summary</th>
                    </tr>
                  </thead>
                  <tbody>
                    {historyLoading ? (
                      <tr>
                        <td colSpan={8} style={{ padding: '36px', textAlign: 'center', color: 'var(--cx-text-3)' }}>
                          <RefreshCw size={20} className="animate-spin" style={{ margin: '0 auto 8px', display: 'block' }} />
                          Loading audit records...
                        </td>
                      </tr>
                    ) : historyRecords.length === 0 ? (
                      <tr>
                        <td colSpan={8} style={{ padding: '36px', textAlign: 'center', color: 'var(--cx-text-3)' }}>
                          No audit records found matching selected filter.
                        </td>
                      </tr>
                    ) : (
                      historyRecords.map((rec) => {
                        const badge = getStatusBadge(rec.health_status)
                        const dateStr = new Date(rec.timestamp * 1000).toLocaleString()

                        return (
                          <tr
                            key={rec.id}
                            style={{
                              borderBottom: '1px solid var(--cx-border)',
                            }}
                            className="gh-row"
                          >
                            <td style={{ padding: '14px 18px', color: 'var(--cx-text-2)' }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                <Clock size={13} color="#9CA3AF" />
                                <span>{dateStr}</span>
                              </div>
                            </td>

                            <td style={{ padding: '14px 18px', fontFamily: 'monospace', color: 'var(--cx-accent)' }}>
                              {rec.gpu_id}
                            </td>

                            <td style={{ padding: '14px 18px' }}>
                              <span
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '5px',
                                  padding: '2px 8px',
                                  borderRadius: '9999px',
                                  backgroundColor: badge.bg,
                                  color: badge.text,
                                  border: `1px solid ${badge.border}`,
                                  fontSize: '11px',
                                  fontWeight: '600',
                                }}
                              >
                                {badge.icon}
                                {badge.label}
                              </span>
                            </td>

                            <td style={{ padding: '14px 18px', fontWeight: '600', color: 'var(--cx-text)' }}>
                              {rec.health_score != null ? `${rec.health_score}%` : 'N/A'}
                            </td>

                            <td style={{ padding: '14px 18px', color: 'var(--cx-text-2)' }}>
                              {rec.temperature_c != null ? `${rec.temperature_c.toFixed(1)} °C` : 'N/A'}
                            </td>

                            <td style={{ padding: '14px 18px', color: 'var(--cx-text-2)' }}>
                              {rec.memory_utilization_pct != null ? `${rec.memory_utilization_pct.toFixed(0)}%` : 'N/A'}
                            </td>

                            <td style={{ padding: '14px 18px', color: 'var(--cx-text-2)' }}>
                              {rec.gpu_utilization_pct != null ? `${rec.gpu_utilization_pct.toFixed(0)}%` : 'N/A'}
                            </td>

                            <td style={{ padding: '14px 18px' }}>
                              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                                {rec.checks_summary ? (
                                  Object.entries(rec.checks_summary).map(([chk, res]) => {
                                    const pillBadge = getStatusBadge(res)
                                    return (
                                      <span
                                        key={chk}
                                        style={{
                                          fontSize: '10px',
                                          padding: '1px 5px',
                                          borderRadius: '3px',
                                          backgroundColor: pillBadge.bg,
                                          color: pillBadge.text,
                                          border: `1px solid ${pillBadge.border}`,
                                        }}
                                      >
                                        {chk}
                                      </span>
                                    )
                                  })
                                ) : (
                                  <span style={{ fontSize: '11px', color: 'var(--cx-text-3)' }}>Complete</span>
                                )}
                              </div>
                            </td>
                          </tr>
                        )
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* ════════════════ TAB 3: DEPLOYMENT READINESS SANDBOX ════════════════ */}
        {activeTab === 'readiness' && (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '24px' }}>
            {/* Input Form */}
            <div
              style={{
                backgroundColor: 'var(--cx-card-a, var(--cx-panel))',
                border: '1px solid var(--cx-border)',
                borderRadius: '12px',
                padding: '24px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px' }}>
                <ShieldCheck size={20} color="#10B981" />
                <h3 style={{ margin: 0, fontSize: '16px', fontWeight: '600', color: 'var(--cx-text)' }}>
                  Workload Deployment Constraints
                </h3>
              </div>
              <p style={{ fontSize: '13px', color: 'var(--cx-text-3)', marginBottom: '20px' }}>
                Evaluate whether a specific GPU meets strict operational criteria before scheduling inference or model weights.
              </p>

              {/* Target GPU */}
              <div style={{ marginBottom: '16px' }}>
                <label style={{ display: 'block', fontSize: '13px', fontWeight: '500', color: 'var(--cx-text-2)', marginBottom: '6px' }}>
                  Target GPU Instance
                </label>
                <select
                  value={readinessGpuId}
                  onChange={(e) => setReadinessGpuId(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '9px 12px',
                    backgroundColor: 'var(--cx-surface)',
                    border: '1px solid var(--cx-border)',
                    borderRadius: '8px',
                    color: 'var(--cx-text)',
                    fontSize: '13px',
                    outline: 'none',
                  }}
                >
                  {fleetSummary?.gpus?.map((g) => (
                    <option key={g.gpu_id} value={g.gpu_id}>
                      {g.name} ({g.gpu_id})
                    </option>
                  ))}
                </select>
              </div>

              {/* Min VRAM */}
              <div style={{ marginBottom: '16px' }}>
                <label style={{ display: 'block', fontSize: '13px', fontWeight: '500', color: 'var(--cx-text-2)', marginBottom: '6px' }}>
                  Minimum Free VRAM (GB)
                </label>
                <input
                  type="number"
                  value={minVramGb}
                  onChange={(e) => setMinVramGb(Number(e.target.value))}
                  style={{
                    width: '100%',
                    padding: '9px 12px',
                    backgroundColor: 'var(--cx-surface)',
                    border: '1px solid var(--cx-border)',
                    borderRadius: '8px',
                    color: 'var(--cx-text)',
                    fontSize: '13px',
                    outline: 'none',
                  }}
                />
              </div>

              {/* CUDA Version */}
              <div style={{ marginBottom: '16px' }}>
                <label style={{ display: 'block', fontSize: '13px', fontWeight: '500', color: 'var(--cx-text-2)', marginBottom: '6px' }}>
                  Required Minimum CUDA Version
                </label>
                <input
                  type="text"
                  value={requiredCuda}
                  onChange={(e) => setRequiredCuda(e.target.value)}
                  placeholder="e.g. 12.0"
                  style={{
                    width: '100%',
                    padding: '9px 12px',
                    backgroundColor: 'var(--cx-surface)',
                    border: '1px solid var(--cx-border)',
                    borderRadius: '8px',
                    color: 'var(--cx-text)',
                    fontSize: '13px',
                    outline: 'none',
                  }}
                />
              </div>

              {/* Compute Capability */}
              <div style={{ marginBottom: '16px' }}>
                <label style={{ display: 'block', fontSize: '13px', fontWeight: '500', color: 'var(--cx-text-2)', marginBottom: '6px' }}>
                  Minimum Compute Capability
                </label>
                <input
                  type="text"
                  value={minComputeCap}
                  onChange={(e) => setMinComputeCap(e.target.value)}
                  placeholder="e.g. 8.0"
                  style={{
                    width: '100%',
                    padding: '9px 12px',
                    backgroundColor: 'var(--cx-surface)',
                    border: '1px solid var(--cx-border)',
                    borderRadius: '8px',
                    color: 'var(--cx-text)',
                    fontSize: '13px',
                    outline: 'none',
                  }}
                />
              </div>

              {/* Max Thermal Threshold */}
              <div style={{ marginBottom: '24px' }}>
                <label style={{ display: 'block', fontSize: '13px', fontWeight: '500', color: 'var(--cx-text-2)', marginBottom: '6px' }}>
                  Maximum Allowed Temperature (°C)
                </label>
                <input
                  type="number"
                  value={maxTemp}
                  onChange={(e) => setMaxTemp(Number(e.target.value))}
                  style={{
                    width: '100%',
                    padding: '9px 12px',
                    backgroundColor: 'var(--cx-surface)',
                    border: '1px solid var(--cx-border)',
                    borderRadius: '8px',
                    color: 'var(--cx-text)',
                    fontSize: '13px',
                    outline: 'none',
                  }}
                />
              </div>

              <button
                onClick={handleTestReadiness}
                disabled={testingReadiness}
                style={{
                  width: '100%',
                  padding: '11px',
                  backgroundColor: 'var(--cx-accent)',
                  color: 'var(--cx-accent-ink)',
                  border: 'none',
                  borderRadius: '8px',
                  fontSize: '14px',
                  fontWeight: '700',
                  cursor: testingReadiness ? 'not-allowed' : 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '8px',
                }}
              >
                {testingReadiness ? (
                  <>
                    <RefreshCw size={16} className="animate-spin" />
                    <span>Evaluating Readiness Engine...</span>
                  </>
                ) : (
                  <>
                    <Play size={16} />
                    <span>Run Deployment Readiness Check</span>
                  </>
                )}
              </button>
            </div>

            {/* Results Output */}
            <div
              style={{
                backgroundColor: 'var(--cx-card-a, var(--cx-panel))',
                border: '1px solid var(--cx-border)',
                borderRadius: '12px',
                padding: '24px',
              }}
            >
              <h3 style={{ margin: '0 0 16px 0', fontSize: '16px', fontWeight: '600', color: 'var(--cx-text)' }}>
                Evaluation Decision
              </h3>

              {readinessError ? (
                <div
                  style={{
                    padding: '14px 16px',
                    borderRadius: '8px',
                    backgroundColor: 'rgba(239, 68, 68, 0.12)',
                    border: '1px solid rgba(239, 68, 68, 0.3)',
                    color: 'var(--cx-danger)',
                    fontSize: '13px',
                  }}
                >
                  {readinessError}
                </div>
              ) : readinessResult ? (
                <div>
                  <div
                    style={{
                      padding: '16px',
                      borderRadius: '10px',
                      backgroundColor: readinessResult.is_ready ? 'rgba(16, 185, 129, 0.12)' : 'rgba(239, 68, 68, 0.12)',
                      border: `1px solid ${readinessResult.is_ready ? 'rgba(16, 185, 129, 0.3)' : 'rgba(239, 68, 68, 0.3)'}`,
                      marginBottom: '20px',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '8px' }}>
                      {readinessResult.is_ready ? (
                        <CheckCircle2 size={24} color="#10B981" />
                      ) : (
                        <AlertCircle size={24} color="#EF4444" />
                      )}
                      <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <div style={{ fontSize: '16px', fontWeight: '700', color: readinessResult.is_ready ? 'var(--cx-accent)' : 'var(--cx-danger)' }}>
                            {readinessResult.is_ready ? 'READY FOR DEPLOYMENT' : 'DEPLOYMENT CONFLICT DETECTED'}
                          </div>
                          <span
                            style={{
                              fontSize: '11px',
                              fontWeight: '700',
                              padding: '2px 8px',
                              borderRadius: '9999px',
                              backgroundColor: readinessResult.is_mock ? 'rgba(245, 158, 11, 0.16)' : 'rgba(16, 185, 129, 0.16)',
                              color: readinessResult.is_mock ? '#F59E0B' : '#10B981',
                              border: `1px solid ${readinessResult.is_mock ? 'rgba(245, 158, 11, 0.35)' : 'rgba(16, 185, 129, 0.35)'}`,
                            }}
                          >
                            {readinessResult.is_mock ? 'SIMULATED MOCK READINESS' : 'LIVE HARDWARE READINESS'}
                          </span>
                        </div>
                        <div style={{ fontSize: '12px', color: 'var(--cx-text-3)', marginTop: '2px' }}>
                          Status: {readinessResult.status} • Telemetry source: {readinessResult.source}
                        </div>
                      </div>
                    </div>

                    <ul style={{ margin: '12px 0 0 0', paddingLeft: '20px', fontSize: '13px', color: 'var(--cx-text-2)' }}>
                      {readinessResult.reasons.map((r, idx) => (
                        <li key={idx} style={{ marginBottom: '4px' }}>
                          {r}
                        </li>
                      ))}
                    </ul>
                  </div>

                  <h4 style={{ fontSize: '13px', fontWeight: '600', color: 'var(--cx-text-3)', marginBottom: '8px', textTransform: 'uppercase' }}>
                    Evaluated Hardware Metrics
                  </h4>
                  <pre
                    style={{
                      backgroundColor: 'var(--cx-surface)',
                      padding: '14px',
                      borderRadius: '8px',
                      fontSize: '12px',
                      color: 'var(--cx-accent)',
                      overflowX: 'auto',
                      border: '1px solid var(--cx-border)',
                    }}
                  >
                    {JSON.stringify(readinessResult.evaluated_metrics, null, 2)}
                  </pre>
                </div>
              ) : (
                <div style={{ padding: '48px 24px', textAlign: 'center', color: 'var(--cx-text-3)' }}>
                  <ShieldCheck size={36} color="var(--cx-text-4)" style={{ margin: '0 auto 12px', display: 'block' }} />
                  Configure workload requirements on the left and click "Run Deployment Readiness Check" to inspect feasibility.
                </div>
              )}
            </div>
          </div>
        )}

        {/* ════════════════ DIAGNOSTIC REPORT MODAL (7 CHECKS BREAKDOWN) ════════════════ */}
        {/* TAB 4: Capacity & Health */}
        {activeTab === 'capacity' && (() => {
          const rawGpus = fleetSummary?.gpus || []
          const hasSynced = rawGpus.some((g) => g.gpu_id.startsWith('mock-listing-'))
          const gpus = hasSynced ? rawGpus.filter((g) => !g.gpu_id.startsWith('sample-gpu-')) : rawGpus
          const getNodeStatus = (g: typeof gpus[number]): 'Available' | 'Paused' | 'Maintenance' => {
            const listingId =
              g.gpu_id.match(/^mock-listing-([0-9a-f-]{36})-\d+$/i)?.[1] || (g as any).listing_id
            const parentStatus = listingId ? listingStatuses[listingId] : undefined
            if (parentStatus === 'paused') return 'Paused'
            if (parentStatus === 'maintenance') return 'Maintenance'
            if (capacityOverrides[g.gpu_id]) return capacityOverrides[g.gpu_id]
            if (g.gpu_id.startsWith('mock-listing-')) return 'Available'
            if (g.health_status === 'critical' || g.health_status === 'unavailable') return 'Maintenance'
            if (g.availability_status !== 'available') return 'Paused'
            return 'Available'
          }
          const availableCount = gpus.filter((g) => getNodeStatus(g) === 'Available').length
          const pausedCount = gpus.filter((g) => getNodeStatus(g) === 'Paused').length
          const maintenanceCount = gpus.filter((g) => getNodeStatus(g) === 'Maintenance').length

          return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
              {capacityNotice && (
                <div
                  style={{
                    padding: '10px 14px',
                    borderRadius: '10px',
                    backgroundColor: 'rgba(16, 185, 129, 0.12)',
                    border: '1px solid rgba(16, 185, 129, 0.3)',
                    color: '#34d399',
                    fontSize: '13px',
                  }}
                >
                  {capacityNotice}
                </div>
              )}

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
                  gap: '16px',
                }}
              >
                {[
                  { label: 'Total GPU Nodes', value: `${gpus.length} GPUs`, color: 'var(--cx-text)' },
                  { label: 'Available GPUs', value: `${availableCount} GPUs`, color: '#34d399' },
                  { label: 'Paused GPUs', value: `${pausedCount} GPUs`, color: '#fbbf24' },
                  { label: 'GPUs Under Maintenance', value: `${maintenanceCount} GPUs`, color: '#f87171' },
                ].map((stat) => (
                  <div
                    key={stat.label}
                    style={{
                      backgroundColor: 'var(--cx-card-a, var(--cx-panel))',
                      border: '1px solid var(--cx-border)',
                      borderRadius: '12px',
                      padding: '18px 20px',
                    }}
                  >
                    <div style={{ fontSize: '12px', color: 'var(--cx-text-3)', fontWeight: 600 }}>{stat.label}</div>
                    <div style={{ fontSize: '26px', fontWeight: 700, color: stat.color, marginTop: '8px' }}>
                      {stat.value}
                    </div>
                  </div>
                ))}
              </div>

              <div
                style={{
                  backgroundColor: 'var(--cx-card-a, var(--cx-panel))',
                  border: '1px solid var(--cx-border)',
                  borderRadius: '12px',
                  padding: '20px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
                  <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 600, color: 'var(--cx-text)' }}>
                    Capacity Allocation by Node
                  </h3>
                  <span style={{ fontSize: '12px', color: 'var(--cx-text-3)' }}>Manage maintenance status</span>
                </div>

                {gpus.length === 0 ? (
                  <div style={{ padding: '24px 0', textAlign: 'center', fontSize: '13px', color: 'var(--cx-text-3)' }}>
                    No GPU nodes reported by the fleet.
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                    {gpus.map((g) => {
                      const st = getNodeStatus(g)
                      const barWidth = st === 'Available' ? '100%' : st === 'Paused' ? '40%' : '15%'
                      const barColor =
                        st === 'Available' ? 'var(--cx-accent, #10b981)' : st === 'Paused' ? '#f59e0b' : '#ef4444'
                      return (
                        <div
                          key={g.gpu_id}
                          style={{
                            padding: '14px',
                            borderRadius: '10px',
                            border: '1px solid var(--cx-border)',
                            backgroundColor: 'rgba(255,255,255,0.02)',
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px', fontSize: '13px' }}>
                            <span style={{ color: 'var(--cx-text)', fontWeight: 600 }}>
                              {g.name} · {g.vendor}
                            </span>
                            <span style={{ color: 'var(--cx-text-3)' }}>{st}</span>
                          </div>
                          <div
                            style={{
                              height: '6px',
                              borderRadius: '999px',
                              backgroundColor: 'rgba(255,255,255,0.08)',
                              overflow: 'hidden',
                              marginBottom: '10px',
                            }}
                          >
                            <div style={{ width: barWidth, height: '100%', backgroundColor: barColor }} />
                          </div>
                          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                            {(['Available', 'Maintenance', 'Paused'] as const).map((nextStatus) => (
                              <button
                                key={nextStatus}
                                type="button"
                                onClick={async () => {
                                  const apiStatus = nextStatus.toLowerCase() as GpuCapacityStatus
                                  setCapacityUpdatingId(g.gpu_id)
                                  try {
                                    const realProviderId = (g as any).provider_id
                                    const scopeProviderId = realProviderId
                                      ? String(realProviderId).toLowerCase()
                                      : g.gpu_id.startsWith('mock-listing-')
                                        ? 'platform'
                                        : String(g.vendor || 'mock').toLowerCase()
                                    const updated = await updateGpuCapacityStatus({
                                      provider_id: scopeProviderId,
                                      gpu_id: g.gpu_id,
                                      region: String((g as any).region || 'default'),
                                      status: apiStatus,
                                      expected_version: capacityVersions[g.gpu_id],
                                    })
                                    if (typeof updated.version === 'number') {
                                      setCapacityVersions((prev) => ({ ...prev, [g.gpu_id]: updated.version as number }))
                                    }
                                    setCapacityOverrides((prev) => ({ ...prev, [g.gpu_id]: nextStatus }))
                                    setCapacityNotice(`GPU "${g.name}" (${g.gpu_id}) set to ${nextStatus}.`)
                                  } catch (err) {
                                    setCapacityNotice(
                                      err instanceof Error ? err.message : `Failed to set GPU "${g.name}" to ${nextStatus}.`,
                                    )
                                    fetchGpuCapacityOverrides()
                                      .then((rows) => {
                                        const nextMap: Record<string, 'Available' | 'Paused' | 'Maintenance'> = {}
                                        const nextVers: Record<string, number> = {}
                                        for (const row of rows) {
                                          const label =
                                            row.status === 'paused'
                                              ? 'Paused'
                                              : row.status === 'maintenance'
                                              ? 'Maintenance'
                                              : 'Available'
                                          nextMap[row.gpu_id] = label
                                          if (typeof row.version === 'number') nextVers[row.gpu_id] = row.version
                                        }
                                        setCapacityOverrides((prev) => ({ ...prev, ...nextMap }))
                                        setCapacityVersions((prev) => ({ ...prev, ...nextVers }))
                                      })
                                      .catch(() => {})
                                  } finally {
                                    setCapacityUpdatingId(null)
                                  }
                                }}
                                disabled={capacityUpdatingId === g.gpu_id}
                                style={{
                                  padding: '6px 12px',
                                  borderRadius: '7px',
                                  border: '1px solid var(--cx-border)',
                                  backgroundColor:
                                    st === nextStatus ? 'rgba(16, 185, 129, 0.16)' : 'rgba(255,255,255,0.04)',
                                  color: st === nextStatus ? 'var(--cx-accent)' : 'var(--cx-text)',
                                  fontSize: '12px',
                                  fontWeight: 600,
                                  cursor: 'pointer',
                                }}
                              >
                                {nextStatus === 'Paused' ? 'Pause' : `Set ${nextStatus}`}
                              </button>
                            ))}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            </div>
          )
        })()}

        {reportModalOpen && (
          <div
            style={{
              position: 'fixed',
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              backgroundColor: 'var(--cx-overlay)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: '20px',
              zIndex: 9999,
              backdropFilter: 'blur(4px)',
            }}
          >
            <div
              style={{
                backgroundColor: 'var(--cx-card-a, var(--cx-panel))',
                border: '1px solid var(--cx-border)',
                borderRadius: '16px',
                width: '100%',
                maxWidth: '850px',
                maxHeight: '90vh',
                overflowY: 'auto',
                boxShadow: '0 20px 40px rgba(0, 0, 0, 0.5)',
                display: 'flex',
                flexDirection: 'column',
              }}
            >
              {/* Modal Header */}
              <div
                style={{
                  padding: '20px 24px',
                  borderBottom: '1px solid var(--cx-border)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  position: 'sticky',
                  top: 0,
                  backgroundColor: 'var(--cx-card-a, var(--cx-panel))',
                  zIndex: 2,
                }}
              >
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <h2 style={{ margin: 0, fontSize: '18px', fontWeight: '700', color: 'var(--cx-text)' }}>
                      {activeReport?.device_info?.name || selectedGpuId}
                    </h2>
                    {activeReport && (
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                          padding: '3px 10px',
                          borderRadius: '9999px',
                          backgroundColor: getStatusBadge(activeReport.status).bg,
                          color: getStatusBadge(activeReport.status).text,
                          border: `1px solid ${getStatusBadge(activeReport.status).border}`,
                          fontSize: '12px',
                          fontWeight: '600',
                        }}
                      >
                        {getStatusBadge(activeReport.status).icon}
                        {getStatusBadge(activeReport.status).label} ({activeReport.score != null ? `${activeReport.score}%` : 'N/A'})
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--cx-text-3)', marginTop: '2px', fontFamily: 'monospace' }}>
                    ID: {selectedGpuId} • Source: {activeReport?.source || 'N/A'} • Driver: {activeReport?.device_info?.driver_version || 'N/A'} • Runtime: {activeReport?.device_info?.cuda_version || 'N/A'}
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  {selectedGpuId && (
                    <button
                      onClick={() => handleTriggerCheck(selectedGpuId)}
                      disabled={triggeringCheck}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        padding: '7px 12px',
                        backgroundColor: 'var(--cx-border)',
                        color: 'var(--cx-accent)',
                        border: '1px solid rgba(16, 185, 129, 0.3)',
                        borderRadius: '6px',
                        fontSize: '12px',
                        fontWeight: '600',
                        cursor: 'pointer',
                      }}
                    >
                      <RefreshCw size={13} className={triggeringCheck ? 'animate-spin' : ''} />
                      <span>{triggeringCheck ? 'Re-checking...' : 'Re-run Checks'}</span>
                    </button>
                  )}
                  <button
                    onClick={() => setReportModalOpen(false)}
                    style={{
                      background: 'none',
                      border: 'none',
                      color: 'var(--cx-text-3)',
                      cursor: 'pointer',
                      padding: '6px',
                      borderRadius: '6px',
                    }}
                  >
                    <X size={20} />
                  </button>
                </div>
              </div>

              {/* Modal Body */}
              <div style={{ padding: '24px' }}>
                {loadingReport ? (
                  <div style={{ padding: '48px', textAlign: 'center', color: 'var(--cx-text-3)' }}>
                    <RefreshCw size={24} className="animate-spin" style={{ margin: '0 auto 12px', display: 'block' }} />
                    Running 7-point capability diagnostics on hardware...
                  </div>
                ) : activeReport ? (
                  <div>
                    {activeReport.persisted === false && activeReport.persistence_error && (
                      <div
                        style={{
                          padding: '12px 16px',
                          borderRadius: '8px',
                          backgroundColor: 'rgba(239, 68, 68, 0.12)',
                          border: '1px solid rgba(239, 68, 68, 0.3)',
                          marginBottom: '16px',
                          fontSize: '13px',
                          color: 'var(--cx-danger)',
                        }}
                      >
                        <strong>Audit Persistence Warning:</strong> {activeReport.persistence_error}
                      </div>
                    )}
                    {activeReport.persisted === true && (
                      <div
                        style={{
                          padding: '10px 14px',
                          borderRadius: '8px',
                          backgroundColor: 'rgba(16, 185, 129, 0.1)',
                          border: '1px solid rgba(16, 185, 129, 0.25)',
                          marginBottom: '16px',
                          fontSize: '12px',
                          color: 'var(--cx-accent)',
                        }}
                      >
                        Health report persisted to audit history database.
                      </div>
                    )}
                    {/* Recommendations Alert if any */}
                    {activeReport.recommendations?.length > 0 && (
                      <div
                        style={{
                          padding: '14px 16px',
                          borderRadius: '8px',
                          backgroundColor: 'rgba(245, 158, 11, 0.12)',
                          border: '1px solid rgba(245, 158, 11, 0.3)',
                          marginBottom: '20px',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--cx-warn)', fontWeight: '600', fontSize: '13px', marginBottom: '4px' }}>
                          <AlertTriangle size={15} />
                          <span>Actionable Recommendations</span>
                        </div>
                        <ul style={{ margin: '4px 0 0 0', paddingLeft: '20px', fontSize: '13px', color: 'var(--cx-text-2)' }}>
                          {activeReport.recommendations.map((rec, idx) => (
                            <li key={idx}>{rec}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {/* The 7 Checks Breakdown Grid */}
                    <h3 style={{ fontSize: '14px', fontWeight: '600', color: 'var(--cx-text-3)', marginBottom: '14px', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                      Diagnostic Checks Breakdown (7 Checks)
                    </h3>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                      {activeReport.checks.map((chk) => {
                        const chkBadge = getStatusBadge(chk.status)
                        return (
                          <div
                            key={chk.name}
                            style={{
                              backgroundColor: 'var(--cx-surface)',
                              border: '1px solid var(--cx-border)',
                              borderRadius: '8px',
                              padding: '14px 16px',
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <span
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '5px',
                                    padding: '2px 8px',
                                    borderRadius: '9999px',
                                    backgroundColor: chkBadge.bg,
                                    color: chkBadge.text,
                                    border: `1px solid ${chkBadge.border}`,
                                    fontSize: '11px',
                                    fontWeight: '600',
                                    textTransform: 'uppercase',
                                  }}
                                >
                                  {chkBadge.icon}
                                  {chk.name}
                                </span>
                                <span style={{ fontSize: '13px', fontWeight: '600', color: 'var(--cx-text)' }}>
                                  {chk.message}
                                </span>
                              </div>

                              <span style={{ fontSize: '11px', color: 'var(--cx-text-4)', fontFamily: 'monospace' }}>
                                {chk.execution_time_ms.toFixed(1)} ms
                              </span>
                            </div>

                            {/* Check details & metrics */}
                            {chk.metrics && Object.keys(chk.metrics).length > 0 && (
                              <div
                                style={{
                                  display: 'flex',
                                  flexWrap: 'wrap',
                                  gap: '12px',
                                  marginTop: '8px',
                                  paddingTop: '8px',
                                  borderTop: '1px solid var(--cx-border)',
                                  fontSize: '12px',
                                  color: 'var(--cx-text-3)',
                                }}
                              >
                                {Object.entries(chk.metrics).map(([k, v]) => (
                                  <div key={k}>
                                    <span style={{ color: 'var(--cx-text-4)' }}>{k}: </span>
                                    <span style={{ color: 'var(--cx-text-2)', fontFamily: 'monospace' }}>
                                      {typeof v === 'object' ? JSON.stringify(v) : String(v)}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            )}

                            {chk.recommendation && (
                              <div style={{ marginTop: '6px', fontSize: '12px', color: 'var(--cx-warn)' }}>
                                💡 {chk.recommendation}
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </div>
                ) : (
                  <div style={{ color: 'var(--cx-danger)', textAlign: 'center', padding: '24px' }}>
                    {reportError || 'Failed to load diagnostic details for this device.'}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </DashboardLayout>
  )
}
