import { useCallback, useEffect, useState } from 'react'
import { Navigate, useSearchParams } from 'react-router-dom'
import { Bot, Cpu, RefreshCw } from 'lucide-react'
import { DashboardLayout } from '../../components/dashboard/DashboardLayout'
import GpuConsoleTab from '../../components/dashboard/GpuConsoleTab'
import LlmConsoleTab from '../../components/dashboard/LlmConsoleTab'
import {
  fetchGpuAdminConsole,
  fetchLlmAdminConsole,
  type GpuConsoleData,
  type LlmConsoleData,
  type TimeRange,
} from '../../lib/adminConsoleService'
import { usePageMeta } from '../../lib/hooks'
import { getSession, getPortalRole } from '../../lib/authStore'
import { CUSTOMER_HOME_PATH } from '../../features/customer/home'

type ConsoleTab = 'gpu' | 'llm'

const TIME_RANGES: TimeRange[] = ['6H', '24H', '7D', '30D']

export default function DashboardOverview() {
  const [searchParams, setSearchParams] = useSearchParams()
  const rawTab = (searchParams.get('tab') || '').toLowerCase()
  const activeTab: ConsoleTab = rawTab === 'llm' ? 'llm' : 'gpu'

  const [timeRange, setTimeRange] = useState<TimeRange>('24H')
  const [refreshNonce, setRefreshNonce] = useState(0)

  const [gpuData, setGpuData] = useState<GpuConsoleData | null>(null)
  const [gpuLoading, setGpuLoading] = useState<boolean>(rawTab !== 'llm')
  const [gpuError, setGpuError] = useState<string | null>(null)

  const [llmData, setLlmData] = useState<LlmConsoleData | null>(null)
  const [llmLoading, setLlmLoading] = useState<boolean>(rawTab === 'llm')
  const [llmError, setLlmError] = useState<string | null>(null)

  usePageMeta(
    activeTab === 'gpu' ? 'GPU Admin Console · Inferxe Dashboard' : 'LLM Admin Console · Inferxe Dashboard',
    'Real-time GPU cluster operations, capacity telemetry, and LLM inference gateway observability.',
  )

  const session = getSession()
  const portalRole = getPortalRole(session?.user?.role)

  const loadGpuConsole = useCallback(
    async (range: TimeRange, signal?: AbortSignal) => {
      setGpuLoading(true)
      setGpuError(null)
      try {
        const res = await fetchGpuAdminConsole(range, signal)
        if (!signal?.aborted) setGpuData(res)
      } catch (err) {
        if (signal?.aborted) return
        setGpuError(err instanceof Error ? err.message : 'Failed to load GPU Admin Console telemetry.')
      } finally {
        if (!signal?.aborted) setGpuLoading(false)
      }
    },
    [],
  )

  const loadLlmConsole = useCallback(
    async (range: TimeRange, signal?: AbortSignal) => {
      setLlmLoading(true)
      setLlmError(null)
      try {
        const res = await fetchLlmAdminConsole(range, signal)
        if (!signal?.aborted) setLlmData(res)
      } catch (err) {
        if (signal?.aborted) return
        setLlmError(err instanceof Error ? err.message : 'Failed to load LLM Admin Console telemetry.')
      } finally {
        if (!signal?.aborted) setLlmLoading(false)
      }
    },
    [],
  )

  useEffect(() => {
    if (portalRole === 'customer') return
    const controller = new AbortController()
    if (activeTab === 'gpu') {
      void loadGpuConsole(timeRange, controller.signal)
    } else {
      void loadLlmConsole(timeRange, controller.signal)
    }
    return () => controller.abort()
  }, [activeTab, loadGpuConsole, loadLlmConsole, portalRole, refreshNonce, timeRange])

  if (portalRole === 'customer') {
    return <Navigate to={CUSTOMER_HOME_PATH} replace />
  }

  const handleTabSwitch = (nextTab: ConsoleTab) => {
    const next = new URLSearchParams(searchParams)
    if (nextTab === 'gpu') next.delete('tab')
    else next.set('tab', 'llm')
    setSearchParams(next, { replace: true })
  }

  const triggerRefresh = () => setRefreshNonce((n) => n + 1)

  const isRefreshing = activeTab === 'gpu' ? gpuLoading : llmLoading

  return (
    <DashboardLayout
      pageTitle="Admin Console"
      breadcrumb={[]}
      hideHeader={true}
    >
      <div className="dash-overview-grid">
        {/* ── Console Header & GPU / LLM Tab Switcher ─────────── */}
        <header className="dash-console-header glass">
          <div className="dash-console-header-left">
            <div className="dash-console-title-row">
              <h1>Admin Console</h1>
              <span className="tag tag--emerald" style={{ fontSize: '0.66rem' }}>
                Live Data
              </span>
            </div>
            <p>
              Monitor real datacenter GPU deployments, capacity &amp; node telemetry alongside LLM gateway throughput, latency, and inference costs.
            </p>
          </div>

          <div className="dash-console-controls">
            <div className="dash-console-tabs" role="tablist" aria-label="Admin Console Views">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'gpu'}
                className={`dash-console-tab ${activeTab === 'gpu' ? 'is-active' : ''}`}
                onClick={() => handleTabSwitch('gpu')}
              >
                <Cpu size={15} />
                <span>GPU Admin Console</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'llm'}
                className={`dash-console-tab ${activeTab === 'llm' ? 'is-active' : ''}`}
                onClick={() => handleTabSwitch('llm')}
              >
                <Bot size={15} />
                <span>LLM Admin Console</span>
              </button>
            </div>

            <div className="dash-console-actions">
              <div className="dash-range-pills" role="group" aria-label="Console Time Window">
                {TIME_RANGES.map((r) => (
                  <button
                    key={r}
                    type="button"
                    className={`dash-metric-pill ${timeRange === r ? 'is-active' : ''}`}
                    onClick={() => setTimeRange(r)}
                  >
                    {r}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="mw-secondary dash-console-refresh"
                onClick={triggerRefresh}
                disabled={isRefreshing}
                aria-label="Refresh console data"
              >
                <RefreshCw size={14} className={isRefreshing ? 'spin' : ''} />
                <span>Refresh</span>
              </button>
            </div>
          </div>
        </header>

        {activeTab === 'gpu' ? (
          <GpuConsoleTab
            data={gpuData}
            loading={gpuLoading}
            error={gpuError}
            timeRange={timeRange}
            onTimeRangeChange={setTimeRange}
            onRetry={triggerRefresh}
          />
        ) : (
          <LlmConsoleTab
            data={llmData}
            loading={llmLoading}
            error={llmError}
            timeRange={timeRange}
            onTimeRangeChange={setTimeRange}
            onRetry={triggerRefresh}
          />
        )}
      </div>
    </DashboardLayout>
  )
}
