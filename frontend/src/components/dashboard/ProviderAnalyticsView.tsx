import { useCallback, useEffect, useMemo, useState } from 'react'
import { Activity, Bot, CheckCircle2, Cpu, RefreshCw, Server, ShieldCheck, TrendingUp, Zap } from 'lucide-react'

type AnalyticsTab = 'gpu' | 'llm'
type ReportingPeriod = '24h' | '7d' | '30d'

interface GpuOfferingRow {
  offer_id?: string
  gpu_id?: string
  gpu_model?: string
  gpu_name?: string
  model?: string
  provider_id?: string
  provider?: string
  region?: string
  available?: boolean
  status?: string
  available_count?: number
  quantity?: number
  price_inr_per_hour?: number
}

const getModelName = (o: GpuOfferingRow) => o.gpu_model || o.gpu_name || o.model || o.gpu_id || ''
const getProviderId = (o: GpuOfferingRow) => o.provider_id || o.provider || ''
const isOfferAvailable = (o: GpuOfferingRow) =>
  o.available === true || String(o.status || '').toLowerCase() === 'available'
const getOfferCount = (o: GpuOfferingRow) =>
  isOfferAvailable(o) ? Number(o.available_count ?? o.quantity ?? 1) : 0

interface GpuProviderRow {
  provider_id?: string
  name?: string
  available?: boolean
  regions?: string[]
}

export function ProviderAnalyticsView() {
  const [activeTab, setActiveTab] = useState<AnalyticsTab>('gpu')
  const [period, setPeriod] = useState<ReportingPeriod>('24h')
  const [providerFilter, setProviderFilter] = useState<string>('all')
  const [modelFilter, setModelFilter] = useState<string>('all')
  const [loading, setLoading] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)
  const [offerings, setOfferings] = useState<GpuOfferingRow[]>([])
  const [providers, setProviders] = useState<GpuProviderRow[]>([])
  const [llmHealth, setLlmHealth] = useState<{ ok?: boolean; status?: string; provider?: string; models?: string[] } | null>(null)
  const [llmModels, setLlmModels] = useState<Array<{ id?: string; name?: string; provider?: string }>>([])
  const [liveAnalytics, setLiveAnalytics] = useState<{
    gpu?: {
      active_deployments?: number
      total_deployments?: number
      failed_deployments?: number
      provisioning_success_rate?: number | null
      deployments?: Array<{ status?: string; gpu_model?: string; provider_id?: string }>
    }
    llm?: { active_deployments?: number; total_deployments?: number }
  } | null>(null)

  const loadData = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [offRes, provRes, llmRes, llmModelsRes, adminAnalyticsRes] = await Promise.allSettled([
        fetch('/api/v1/gpu/offerings'),
        fetch('/api/v1/gpu/providers'),
        fetch('/api/llm/health'),
        fetch('/api/llm/models'),
        fetch(`/api/v1/gpu/admin/analytics?period=${encodeURIComponent(period)}`),
      ])
      if (offRes.status === 'fulfilled' && offRes.value.ok) {
        const body = await offRes.value.json()
        setOfferings(Array.isArray(body?.offerings) ? body.offerings : Array.isArray(body) ? body : [])
      }
      if (provRes.status === 'fulfilled' && provRes.value.ok) {
        const body = await provRes.value.json()
        setProviders(Array.isArray(body?.providers) ? body.providers : Array.isArray(body) ? body : [])
      }
      if (llmRes.status === 'fulfilled' && llmRes.value.ok) {
        const body = await llmRes.value.json()
        setLlmHealth(body && typeof body === 'object' ? body : null)
      }
      if (llmModelsRes.status === 'fulfilled' && llmModelsRes.value.ok) {
        const body = await llmModelsRes.value.json()
        setLlmModels(Array.isArray(body?.models) ? body.models : Array.isArray(body) ? body : [])
      }
      if (adminAnalyticsRes.status === 'fulfilled' && adminAnalyticsRes.value.ok) {
        const body = await adminAnalyticsRes.value.json()
        if (body && typeof body === 'object') setLiveAnalytics(body)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load provider analytics.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    loadData()
    const timer = window.setInterval(loadData, 30000)
    return () => window.clearInterval(timer)
  }, [loadData, period])

  const filteredOfferings = useMemo(() => {
    return offerings.filter((o) => {
      if (providerFilter !== 'all' && getProviderId(o) !== providerFilter) return false
      if (modelFilter !== 'all' && getModelName(o) !== modelFilter) return false
      return true
    })
  }, [offerings, providerFilter, modelFilter])

  const availableInventory = useMemo(
    () => filteredOfferings.reduce((sum, o) => sum + getOfferCount(o), 0),
    [filteredOfferings],
  )
  const unavailableOfferings = useMemo(
    () => filteredOfferings.filter((o) => !isOfferAvailable(o)).length,
    [filteredOfferings],
  )
  const uniqueModels = useMemo(
    () => Array.from(new Set(offerings.map(getModelName).filter(Boolean))),
    [offerings],
  )
  const uniqueProviders = useMemo(
    () => Array.from(new Set(offerings.map(getProviderId).filter(Boolean))),
    [offerings],
  )

  return (
    <div className="mw-analytics-root" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div className="mw-panel" style={{ padding: '14px 18px' }}>
        <div className="mw-panel-head" style={{ flexWrap: 'wrap', gap: 12 }}>
          <div className="dash-console-tabs" role="tablist" aria-label="Provider Analytics Views">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'gpu'}
              className={`dash-console-tab ${activeTab === 'gpu' ? 'is-active' : ''}`}
              onClick={() => setActiveTab('gpu')}
            >
              <Cpu size={15} />
              <span>GPU Analytics</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'llm'}
              className={`dash-console-tab ${activeTab === 'llm' ? 'is-active' : ''}`}
              onClick={() => setActiveTab('llm')}
            >
              <Bot size={15} />
              <span>LLM Analytics</span>
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {(['24h', '7d', '30d'] as const).map((r) => (
              <button
                key={r}
                type="button"
                className={`mw-filter-pill ${period === r ? 'is-active' : ''}`}
                onClick={() => setPeriod(r)}
              >
                {r === '24h' ? 'Last 24h' : r === '7d' ? '7 days' : '30 days'}
              </button>
            ))}

            {activeTab === 'gpu' && (
              <>
                <select
                  aria-label="Filter by provider"
                  value={providerFilter}
                  onChange={(e) => setProviderFilter(e.target.value)}
                  className="mw-select"
                >
                  <option value="all">All providers</option>
                  {uniqueProviders.map((p) => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
                <select
                  aria-label="Filter by GPU model"
                  value={modelFilter}
                  onChange={(e) => setModelFilter(e.target.value)}
                  className="mw-select"
                >
                  <option value="all">All GPU models</option>
                  {uniqueModels.map((m) => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                </select>
              </>
            )}

            <button
              type="button"
              className="mw-filter-pill"
              onClick={loadData}
              disabled={loading}
              aria-label="Refresh analytics"
            >
              <RefreshCw size={14} /> {loading ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>
        </div>
        {error && (
          <p className="mw-muted" style={{ color: '#ef4444', marginTop: 8 }}>{error}</p>
        )}
      </div>

      {activeTab === 'gpu' ? (
        <>
          <div className="mw-stat-grid">
            <div className="mw-metric">
              <div className="mw-metric-top"><span>Cluster Utilization</span><span className="mw-icon-box"><Activity /></span></div>
              <strong>Not yet monitored</strong>
            </div>
            <div className="mw-metric">
              <div className="mw-metric-top"><span>Uptime SLA ({period})</span><span className="mw-icon-box"><ShieldCheck /></span></div>
              <strong>Not yet monitored</strong>
            </div>
            <div className="mw-metric">
              <div className="mw-metric-top"><span>Available GPU Inventory</span><span className="mw-icon-box"><Zap /></span></div>
              <strong>{availableInventory}</strong>
            </div>
            <div className="mw-metric">
              <div className="mw-metric-top"><span>Avg GPU Utilization</span><span className="mw-icon-box"><TrendingUp /></span></div>
              <strong>Not yet monitored</strong>
            </div>
          </div>

          <div className="mw-two-col">
            <div className="mw-panel">
              <div className="mw-panel-head">
                <h3>Utilization by GPU Model</h3>
                <span className="mw-muted">Live inventory ({filteredOfferings.length} offerings)</span>
              </div>
              {uniqueModels.length === 0 ? (
                <p className="mw-muted">Data unavailable</p>
              ) : (
                uniqueModels
                  .filter((m) => modelFilter === 'all' || m === modelFilter)
                  .map((model) => {
                    const modelOffers = filteredOfferings.filter((o) => getModelName(o) === model)
                    const count = modelOffers.reduce((s, o) => s + getOfferCount(o), 0)
                    return (
                      <div className="mw-progress-row" key={model}>
                        <div>
                          <span>{model}</span>
                          <strong>{count} available · Utilization: Not yet monitored</strong>
                        </div>
                      </div>
                    )
                  })
              )}
            </div>

            <div className="mw-panel">
              <div className="mw-panel-head">
                <h3>GPU Reliability &amp; Availability</h3>
                <span className="mw-muted">Real-time provider feed</span>
              </div>
              <div className="mw-check-row">
                <CheckCircle2 size={16} />
                <span>Available GPU inventory</span>
                <strong>{availableInventory}</strong>
              </div>
              <div className="mw-check-row">
                <Server size={16} />
                <span>Unavailable / paused offerings</span>
                <strong>{unavailableOfferings}</strong>
              </div>
              <div className="mw-check-row">
                <Activity size={16} />
                <span>Active GPU deployments</span>
                <strong>{liveAnalytics?.gpu ? liveAnalytics.gpu.active_deployments ?? 0 : 'Not yet monitored'}</strong>
              </div>
              <div className="mw-check-row">
                <ShieldCheck size={16} />
                <span>GPU provisioning success rate</span>
                <strong>
                  {liveAnalytics?.gpu?.provisioning_success_rate !== null &&
                  liveAnalytics?.gpu?.provisioning_success_rate !== undefined
                    ? `${liveAnalytics.gpu.provisioning_success_rate}%`
                    : 'Not yet monitored'}
                </strong>
              </div>
            </div>
          </div>

          <div className="mw-panel" style={{ marginTop: 16 }}>
            <div className="mw-panel-head">
              <h3>Provider Performance</h3>
              <span className="mw-muted">{providers.length || uniqueProviders.length} configured providers</span>
            </div>
            <div style={{ overflowX: 'auto' }}>
              <table className="mw-table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Provider</th>
                    <th>GPU Models</th>
                    <th>Available Inventory</th>
                    <th>Utilization</th>
                    <th>Uptime</th>
                    <th>Avg Provisioning Time</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {(providers.length > 0 ? providers : uniqueProviders.map((id) => ({ provider_id: id, name: id, available: true }))).map((p) => {
                    const pid = p.provider_id || p.name || 'unknown'
                    const pOffers = filteredOfferings.filter((o) => getProviderId(o) === pid)
                    const models = Array.from(new Set(pOffers.map(getModelName).filter(Boolean)))
                    const avail = pOffers.reduce((s, o) => s + getOfferCount(o), 0)
                    return (
                      <tr key={pid}>
                        <td><strong>{p.name || pid}</strong></td>
                        <td>{models.length > 0 ? models.join(', ') : 'Data unavailable'}</td>
                        <td>{avail}</td>
                        <td>Not yet monitored</td>
                        <td>Not yet monitored</td>
                        <td>Not yet monitored</td>
                        <td>{p.available !== false ? 'Available' : 'Unavailable'}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="mw-stat-grid">
            <div className="mw-metric">
              <div className="mw-metric-top"><span>Total Inference Requests ({period})</span><span className="mw-icon-box"><Activity /></span></div>
              <strong>Not yet monitored</strong>
            </div>
            <div className="mw-metric">
              <div className="mw-metric-top"><span>Active LLM Providers</span><span className="mw-icon-box"><Server /></span></div>
              <strong>{llmHealth?.ok || llmHealth?.status === 'ok' || llmHealth?.status === 'healthy' ? '1' : 'Data unavailable'}</strong>
            </div>
            <div className="mw-metric">
              <div className="mw-metric-top"><span>Average Response Latency</span><span className="mw-icon-box"><TrendingUp /></span></div>
              <strong>Not yet monitored</strong>
            </div>
            <div className="mw-metric">
              <div className="mw-metric-top"><span>Success Rate</span><span className="mw-icon-box"><ShieldCheck /></span></div>
              <strong>Not yet monitored</strong>
            </div>
          </div>

          <div className="mw-two-col">
            <div className="mw-panel" style={{ padding: '18px 20px' }}>
              <div className="mw-panel-head" style={{ marginBottom: 10 }}>
                <h3>LLM Provider Utilization</h3>
                <span className="mw-muted">Configured inference gateway</span>
              </div>
              <p className="mw-muted" style={{ margin: 0, lineHeight: 1.5 }}>
                {llmHealth?.ok || llmHealth?.status === 'ok' || llmHealth?.status === 'healthy'
                  ? `LLM Gateway online (${llmHealth.provider || 'configured'}). ${llmModels.length} model(s) configured. Request & token telemetry is not yet monitored.`
                  : 'Data unavailable'}
              </p>
            </div>

            <div className="mw-panel" style={{ padding: '18px 20px' }}>
              <div className="mw-panel-head" style={{ marginBottom: 10 }}>
                <h3>LLM Usage Trends ({period})</h3>
                <span className="mw-muted">Historical telemetry</span>
              </div>
              <p className="mw-muted" style={{ margin: 0, lineHeight: 1.5 }}>
                Not yet monitored — time-series request, token, and latency telemetry is not yet collected.
              </p>
            </div>
          </div>

          <div className="mw-panel" style={{ padding: '18px 20px' }}>
            <div className="mw-panel-head" style={{ marginBottom: 10 }}>
              <h3>Model Performance Comparison</h3>
              <span className="mw-muted">Request volume, tokens &amp; latency</span>
            </div>
            {llmModels.length === 0 ? (
              <p className="mw-muted" style={{ margin: 0, lineHeight: 1.5 }}>
                Not yet monitored — per-model inference analytics will appear here once gateway telemetry aggregation is enabled.
              </p>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table className="mw-table" style={{ width: '100%' }}>
                  <thead>
                    <tr>
                      <th>Model</th>
                      <th>Provider</th>
                      <th>Requests ({period})</th>
                      <th>Input / Output Tokens</th>
                      <th>Avg Latency</th>
                      <th>Success Rate</th>
                    </tr>
                  </thead>
                  <tbody>
                    {llmModels.map((m, idx) => (
                      <tr key={m.id || m.name || idx}>
                        <td><strong>{m.name || m.id || 'Model'}</strong></td>
                        <td>{m.provider || llmHealth?.provider || 'Configured'}</td>
                        <td>Not yet monitored</td>
                        <td>Not yet monitored</td>
                        <td>Not yet monitored</td>
                        <td>Not yet monitored</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}
