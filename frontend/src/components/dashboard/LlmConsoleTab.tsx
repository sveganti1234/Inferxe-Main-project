import { useId, useMemo, useState } from 'react'
import {
  Activity,
  AlertCircle,
  Bot,
  CheckCircle2,
  Clock,
  Cpu,
  Gauge,
  RefreshCw,
  Wallet,
} from 'lucide-react'
import { motion } from 'framer-motion'
import { Tilt } from '../ui/Tilt'
import type { LlmConsoleData, LlmTelemetryPoint, TimeRange } from '../../lib/adminConsoleService'

interface LlmConsoleTabProps {
  data: LlmConsoleData | null
  loading: boolean
  error: string | null
  timeRange: TimeRange
  onTimeRangeChange: (range: TimeRange) => void
  onRetry: () => void
}

type LlmChartMetric = 'requests' | 'throughput_tok_s' | 'avg_latency_ms' | 'total_tokens' | 'success_rate_pct' | 'cost'

const LLM_CHART_METRICS: Array<{
  key: LlmChartMetric
  label: string
  format: (v: number) => string
}> = [
  { key: 'requests', label: 'Requests', format: (v) => `${Math.round(v).toLocaleString('en-IN')}` },
  { key: 'throughput_tok_s', label: 'Throughput', format: (v) => `${v.toFixed(1)} tok/s` },
  { key: 'avg_latency_ms', label: 'Avg Latency', format: (v) => `${Math.round(v)} ms` },
  { key: 'total_tokens', label: 'Tokens', format: (v) => formatCompactCount(v) },
  { key: 'success_rate_pct', label: 'Success %', format: (v) => `${v.toFixed(1)}%` },
  { key: 'cost', label: 'LLM Cost', format: (v) => formatInrCost(v) },
]

function formatCompactCount(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return Math.round(n).toLocaleString('en-IN')
}

function formatInrCost(amount: number | null | undefined, currency = 'INR'): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return '—'
  if (currency !== 'INR') return `${currency} ${amount}`
  const digits = amount > 0 && amount < 1 ? 4 : 2
  return `₹${amount.toLocaleString('en-IN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return '—'
  return new Date(ts).toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function buildSparklinePath(values: number[]): string | null {
  if (values.length < 2) return null
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = max - min || 1
  return values
    .map((v, idx) => {
      const x = (idx / (values.length - 1)) * 100
      const norm = (v - min) / span
      const y = 27 - norm * 21
      return `${idx === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`
    })
    .join(' ')
}

function RealLlmSparkline({
  points,
  pick,
}: {
  points: LlmTelemetryPoint[]
  pick: (p: LlmTelemetryPoint) => number | null
}) {
  // Buckets with no qualifying requests are skipped rather than drawn as 0.
  const values = points.map(pick).filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
  const path = buildSparklinePath(values)
  return (
    <div className="dash-sparkline-wrap">
      <svg
        viewBox="0 0 100 32"
        preserveAspectRatio="none"
        style={{
          width: '100%',
          height: 32,
          display: 'block',
          overflow: 'visible',
          filter: path ? 'drop-shadow(0 0 5px rgba(80, 227, 150, 0.4))' : 'none',
        }}
      >
        {path ? (
          <path
            d={path}
            fill="none"
            stroke="#50e396"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : (
          <line
            x1="0"
            y1="22"
            x2="100"
            y2="22"
            stroke="rgba(80, 227, 150, 0.25)"
            strokeWidth="1.5"
            strokeDasharray="3 3"
          />
        )}
      </svg>
    </div>
  )
}

function statusPillClass(rawStatus: string): string {
  const s = rawStatus.toLowerCase()
  if (s === 'success' || s === 'healthy' || s === 'enabled' || s === 'configured') return 'tag--emerald'
  if (s === 'failed' || s === 'error' || s === 'unhealthy' || s === 'interrupted') return 'tag--danger'
  return 'tag--clay'
}

export default function LlmConsoleTab({
  data,
  loading,
  error,
  timeRange,
  onTimeRangeChange,
  onRetry,
}: LlmConsoleTabProps) {
  const [chartMetric, setChartMetric] = useState<LlmChartMetric>('requests')
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const gradientId = useId()

  const metricMeta = LLM_CHART_METRICS.find((m) => m.key === chartMetric) || LLM_CHART_METRICS[0]

  const chartGeometry = useMemo(() => {
    // Only buckets that have a value for this metric are plotted (no requests -> no latency, not 0 ms).
    const pts = (data?.telemetry_points || []).filter((p) => Number.isFinite(p[chartMetric] as number))
    if (!pts.length) {
      return { linePath: '', areaPath: '', coords: [] as Array<{ x: number; y: number; value: number; pt: LlmTelemetryPoint }>, latest: 0, peak: 0, avg: 0 }
    }
    const vals = pts.map((p) => Number(p[chartMetric]))
    const min = Math.min(...vals, 0)
    const max = Math.max(...vals)
    const span = max - min || 1
    const width = 900
    const height = 140
    const padX = 14
    const padTop = 14
    const padBottom = 18

    const coords = pts.map((pt, i) => {
      const value = Number(pt[chartMetric])
      const x = pts.length === 1 ? width / 2 : padX + (i / (pts.length - 1)) * (width - padX * 2)
      const y = height - padBottom - ((value - min) / span) * (height - padTop - padBottom)
      return { x, y, value, pt }
    })

    const linePath = coords.map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ')
    const areaPath =
      coords.length >= 2
        ? `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${height} L ${coords[0].x.toFixed(1)} ${height} Z`
        : ''

    return {
      linePath,
      areaPath,
      coords,
      latest: vals[vals.length - 1] ?? 0,
      peak: max,
      avg: vals.reduce((s, v) => s + v, 0) / vals.length,
    }
  }, [chartMetric, data?.telemetry_points])

  if (loading && !data) {
    return (
      <div className="dash-console-state glass" role="status" aria-live="polite">
        <RefreshCw size={18} className="spin" />
        <span>Loading LLM gateway models, inference requests, tokens, throughput, latency, and cost metrics...</span>
      </div>
    )
  }

  if (error && !data) {
    return (
      <div className="dash-console-state dash-console-state--error glass" role="alert">
        <AlertCircle size={18} />
        <span style={{ flex: 1 }}>{error}</span>
        <button type="button" className="mw-secondary" onClick={onRetry}>
          Retry
        </button>
      </div>
    )
  }

  if (!data) return null

  const { kpis, telemetry_points: pts, providers, models, recent_requests: recentRequests, warnings, health_probe } = data
  const activeHover =
    hoverIdx !== null && chartGeometry.coords[hoverIdx]
      ? chartGeometry.coords[hoverIdx]
      : chartGeometry.coords[chartGeometry.coords.length - 1] || null

  const totalResolved = kpis.success_requests + kpis.failed_requests
  const successBarPct = totalResolved > 0 ? Math.round((kpis.success_requests / totalResolved) * 100) : 0
  const failedBarPct = totalResolved > 0 ? Math.max(0, 100 - successBarPct) : 0

  return (
    <div className="dash-console-tab-body" role="tabpanel" aria-label="LLM Admin Console">
      {error && (
        <div className="dash-console-banner dash-console-banner--error" role="alert">
          <AlertCircle size={15} />
          <span style={{ flex: 1 }}>{error}</span>
          <button type="button" className="mw-secondary" onClick={onRetry}>
            Retry
          </button>
        </div>
      )}

      {warnings.length > 0 && (
        <div className="dash-console-banner" role="status">
          <AlertCircle size={15} />
          <span>{warnings.join(' · ')}</span>
        </div>
      )}

      {/* ── 1. Top 4 Real LLM KPI Cards ───────────────────────── */}
      <motion.section
        className="dash-stats-row"
        aria-label="LLM Console Key Performance Indicators"
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35 }}
      >
        <Tilt max={5} className="dash-stat-tilt">
          <div className="dash-stat-card glass glass--lift">
            <div className="dash-stat-head">
              <span className="dash-stat-label engrave">Active Models &amp; Requests</span>
              <Bot size={14} className="dash-stat-icon" />
            </div>
            <div className="dash-stat-value readout">{kpis.active_models}</div>
            <div className="dash-stat-sub">
              {kpis.total_models} models ({kpis.catalog_models} in catalog) · {kpis.total_requests.toLocaleString('en-IN')} requests ({timeRange})
            </div>
            <RealLlmSparkline points={pts} pick={(p) => p.requests} />
          </div>
        </Tilt>

        <Tilt max={5} className="dash-stat-tilt">
          <div className="dash-stat-card glass glass--lift">
            <div className="dash-stat-head">
              <span className="dash-stat-label engrave">Tokens (In / Out)</span>
              <Activity size={14} className="dash-stat-icon" />
            </div>
            <div className="dash-stat-value readout">{formatCompactCount(kpis.total_tokens)}</div>
            <div className="dash-stat-sub">
              {formatCompactCount(kpis.total_input_tokens)} input · {formatCompactCount(kpis.total_output_tokens)} output
            </div>
            <RealLlmSparkline points={pts} pick={(p) => p.total_tokens} />
          </div>
        </Tilt>

        <Tilt max={5} className="dash-stat-tilt">
          <div className="dash-stat-card glass glass--lift">
            <div className="dash-stat-head">
              <span className="dash-stat-label engrave">Throughput &amp; Latency</span>
              <Gauge size={14} className="dash-stat-icon" />
            </div>
            <div className="dash-stat-value readout">
              {kpis.avg_throughput_tok_s !== null ? `${kpis.avg_throughput_tok_s} tok/s` : '—'}
            </div>
            <div className="dash-stat-sub">
              Avg {kpis.avg_latency_ms !== null ? `${kpis.avg_latency_ms} ms` : '—'} · P95{' '}
              {kpis.p95_latency_ms !== null ? `${kpis.p95_latency_ms} ms` : '—'}
            </div>
            <RealLlmSparkline points={pts} pick={(p) => p.throughput_tok_s} />
          </div>
        </Tilt>

        <Tilt max={5} className="dash-stat-tilt">
          <div className="dash-stat-card glass glass--lift">
            <div className="dash-stat-head">
              <span className="dash-stat-label engrave">Success Rate &amp; LLM Cost</span>
              <Wallet size={14} className="dash-stat-icon" />
            </div>
            <div className="dash-stat-value readout">
              {kpis.success_rate_pct !== null ? `${kpis.success_rate_pct}%` : '—'}
            </div>
            <div className="dash-stat-sub">
              Failed {kpis.failure_rate_pct !== null ? `${kpis.failure_rate_pct}%` : '—'} · Cost {formatInrCost(kpis.total_llm_cost)}
            </div>
            <RealLlmSparkline points={pts} pick={(p) => p.cost} />
          </div>
        </Tilt>
      </motion.section>

      {/* ── 2. Success / Failure Ratio & Gateway Health ───────── */}
      <section className="dash-panel-card glass dash-capacity-strip" aria-label="LLM Request Outcome Ratio">
        <div className="dash-capacity-head">
          <div>
            <span className="dash-panel-title" style={{ fontSize: '0.84rem' }}>
              Inference Outcome Breakdown &amp; Gateway Health
            </span>
            <small className="dash-muted-copy">
              {kpis.success_requests} succeeded · {kpis.failed_requests} failed ·{' '}
              Health probe: {health_probe.status === 'online' ? (health_probe.overall_status || 'Online') : 'Unavailable'}
            </small>
          </div>
          <div className="dash-capacity-legend">
            <span><i className="dot dot--available" /> Success ({kpis.success_requests})</span>
            <span><i className="dot dot--danger" /> Failed ({kpis.failed_requests})</span>
          </div>
        </div>
        <div className="dash-capacity-bar" role="img" aria-label={`Success ${successBarPct}%, Failed ${failedBarPct}%`}>
          {successBarPct > 0 && <div className="dash-cap-seg dash-cap-seg--available" style={{ width: `${successBarPct}%` }} />}
          {failedBarPct > 0 && <div className="dash-cap-seg dash-cap-seg--danger" style={{ width: `${failedBarPct}%` }} />}
        </div>
      </section>

      {/* ── 3. Interactive LLM Analytics Graph ────────────────── */}
      <section className="dash-panel-card dash-panel-card--telemetry glass glass--lift" aria-label="LLM Inference Analytics Graph">
        <div className="dash-telemetry-header-bar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span className="dash-panel-title" style={{ fontSize: '0.84rem' }}>
              LLM Inference Analytics · Last {timeRange}
            </span>
            <span className="tag tag--emerald" style={{ fontSize: '0.64rem' }}>
              Live Telemetry
            </span>
          </div>

          <div className="dash-llm-chart-controls">
            <div className="dash-metric-pills" role="tablist" aria-label="LLM chart metric">
              {LLM_CHART_METRICS.map((m) => (
                <button
                  key={m.key}
                  type="button"
                  role="tab"
                  aria-selected={chartMetric === m.key}
                  className={`dash-metric-pill ${chartMetric === m.key ? 'is-active' : ''}`}
                  onClick={() => setChartMetric(m.key)}
                >
                  {m.label}
                </button>
              ))}
            </div>
            <div className="dash-range-pills" role="group" aria-label="LLM time window">
              {(['6H', '24H', '7D', '30D'] as TimeRange[]).map((r) => (
                <button
                  key={r}
                  type="button"
                  className={`dash-metric-pill ${timeRange === r ? 'is-active' : ''}`}
                  onClick={() => onTimeRangeChange(r)}
                >
                  {r}
                </button>
              ))}
            </div>
          </div>
        </div>

        {chartGeometry.coords.length === 0 ? (
          <div className="dash-console-empty-inline" style={{ padding: '32px 18px' }}>
            <Clock size={16} />
            <span>
              {pts.length === 0
                ? `No LLM inference requests recorded in the last ${timeRange}.`
                : `No ${metricMeta.label.toLowerCase()} data in the last ${timeRange} (no successful timed requests).`}
            </span>
          </div>
        ) : (
          <div className="dash-llm-chart-wrap">
            <div className="dash-llm-chart-summary">
              <span>Latest: <strong className="readout">{metricMeta.format(chartGeometry.latest)}</strong></span>
              <span>Peak: <strong className="readout">{metricMeta.format(chartGeometry.peak)}</strong></span>
              <span>Avg: <strong className="readout">{metricMeta.format(chartGeometry.avg)}</strong></span>
              {activeHover && (
                <span className="dash-muted-copy">
                  {activeHover.pt.time} · {activeHover.pt.requests} reqs ·{' '}
                  {activeHover.pt.throughput_tok_s !== null ? `${activeHover.pt.throughput_tok_s} tok/s` : '— tok/s'} ·{' '}
                  {activeHover.pt.avg_latency_ms !== null ? `${activeHover.pt.avg_latency_ms} ms` : '— ms'}
                </span>
              )}
            </div>
            <svg
              viewBox="0 0 900 148"
              preserveAspectRatio="none"
              style={{ width: '100%', height: 150, display: 'block', overflow: 'visible' }}
              onMouseLeave={() => setHoverIdx(null)}
            >
              <defs>
                <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="rgba(80, 227, 150, 0.32)" />
                  <stop offset="100%" stopColor="rgba(80, 227, 150, 0.0)" />
                </linearGradient>
              </defs>
              {chartGeometry.areaPath && <path d={chartGeometry.areaPath} fill={`url(#${gradientId})`} />}
              {chartGeometry.linePath && (
                <path
                  d={chartGeometry.linePath}
                  fill="none"
                  stroke="#50e396"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}
              {chartGeometry.coords.map((c, idx) => (
                <g key={c.pt.timestamp} onMouseEnter={() => setHoverIdx(idx)} style={{ cursor: 'pointer' }}>
                  <circle cx={c.x} cy={c.y} r={hoverIdx === idx ? 5 : 3} fill="#50e396" />
                  <rect x={Math.max(0, c.x - 16)} y={0} width={32} height={140} fill="transparent" />
                </g>
              ))}
            </svg>
            <div className="dash-llm-x-axis">
              {pts
                .filter((_, idx) => idx === 0 || idx === pts.length - 1 || idx % Math.max(1, Math.floor(pts.length / 6)) === 0)
                .map((p) => (
                  <span key={p.timestamp}>{p.time}</span>
                ))}
            </div>
          </div>
        )}
      </section>

      {/* ── 4. Provider Performance ─────────────────────────────── */}
      <section className="dash-panel-card glass dash-console-card" aria-label="LLM Provider Performance">
        <div className="dash-panel-card-head">
          <div>
            <h3 className="dash-panel-title">LLM Provider Performance</h3>
            <small className="dash-muted-copy">
              Configured adapters, health checks, throughput, latency, success rates, and costs
            </small>
          </div>
          <span className="tag tag--emerald">{providers.length} Providers</span>
        </div>

        {providers.length === 0 ? (
          <div className="dash-console-empty-inline">
            <Cpu size={16} />
            <span>No LLM providers configured or observed in this window.</span>
          </div>
        ) : (
          <div className="dash-console-table-wrap">
            <table className="dash-console-table">
              <thead>
                <tr>
                  <th>Provider</th>
                  <th>Config / Health</th>
                  <th>Requests</th>
                  <th>Success %</th>
                  <th>Avg / P95 Latency</th>
                  <th>Throughput</th>
                  <th>Tokens (In / Out)</th>
                  <th style={{ textAlign: 'right' }}>LLM Cost</th>
                </tr>
              </thead>
              <tbody>
                {providers.map((p) => (
                  <tr key={p.provider_id}>
                    <td>
                      <strong>{p.display_name}</strong>
                    </td>
                    <td>
                      <div style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
                        <span className={`tag ${p.configured ? 'tag--emerald' : 'tag--clay'}`}>
                          {p.configured ? 'Configured' : 'Unconfigured'}
                        </span>
                        {p.health_status && (
                          <span className={`tag ${statusPillClass(p.health_status)}`}>{p.health_status}</span>
                        )}
                      </div>
                    </td>
                    <td className="readout">{p.requests.toLocaleString('en-IN')}</td>
                    <td className="readout">
                      {p.success_rate_pct !== null ? `${p.success_rate_pct}%` : '—'}
                    </td>
                    <td className="readout">
                      {p.avg_latency_ms !== null ? `${p.avg_latency_ms} ms` : '—'} /{' '}
                      {p.p95_latency_ms !== null ? `${p.p95_latency_ms} ms` : '—'}
                    </td>
                    <td className="readout">
                      {p.throughput_tok_s !== null ? `${p.throughput_tok_s} tok/s` : '—'}
                    </td>
                    <td className="readout">
                      {formatCompactCount(p.input_tokens)} / {formatCompactCount(p.output_tokens)}
                    </td>
                    <td className="readout" style={{ textAlign: 'right' }}>{formatInrCost(p.total_cost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ── 5. Active Models & Recent Inference Requests ───────── */}
      <div className="dash-console-split">
        <section className="dash-panel-card glass dash-console-card" aria-label="Active LLM Models">
          <div className="dash-panel-card-head">
            <div>
              <h3 className="dash-panel-title">Active Models</h3>
              <small className="dash-muted-copy">Gateway catalog endpoints &amp; live request activity</small>
            </div>
            <span className="tag tag--emerald">{kpis.active_models} Active</span>
          </div>

          {models.length === 0 ? (
            <div className="dash-console-empty-inline">
              <Bot size={16} />
              <span>No active LLM models configured in database or telemetry.</span>
            </div>
          ) : (
            <div className="dash-console-table-wrap">
              <table className="dash-console-table">
                <thead>
                  <tr>
                    <th>Model</th>
                    <th>Provider</th>
                    <th>Reqs</th>
                    <th>Success</th>
                    <th>Tokens</th>
                    <th>State</th>
                  </tr>
                </thead>
                <tbody>
                  {models.slice(0, 15).map((m) => (
                    <tr key={m.id}>
                      <td>
                        <strong className="dash-mono">{m.id}</strong>
                      </td>
                      <td>{m.provider}</td>
                      <td className="readout">{m.requests}</td>
                      <td className="readout">{m.success_rate_pct !== null ? `${m.success_rate_pct}%` : '—'}</td>
                      <td className="readout">{formatCompactCount(m.total_tokens)}</td>
                      <td>
                        <span className={`tag ${m.enabled ? 'tag--emerald' : 'tag--clay'}`}>
                          {m.enabled === null ? 'Not in catalogue' : m.enabled ? 'Enabled' : 'Disabled'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="dash-panel-card glass dash-console-card" aria-label="Recent Inference Requests">
          <div className="dash-panel-card-head">
            <div>
              <h3 className="dash-panel-title">Recent Inference Requests</h3>
              <small className="dash-muted-copy">Live request logs from Supabase (`inference_requests`)</small>
            </div>
            <span className="tag tag--emerald">{recentRequests.length} Logs</span>
          </div>

          {recentRequests.length === 0 ? (
            <div className="dash-console-empty-inline">
              <CheckCircle2 size={16} />
              <span>No inference requests in the last {timeRange}.</span>
            </div>
          ) : (
            <div className="dash-console-table-wrap">
              <table className="dash-console-table">
                <thead>
                  <tr>
                    <th>Model</th>
                    <th>Status</th>
                    <th>Tokens</th>
                    <th>Latency</th>
                    <th>Cost</th>
                    <th>Time</th>
                  </tr>
                </thead>
                <tbody>
                  {recentRequests.slice(0, 15).map((req) => (
                    <tr key={req.id}>
                      <td>
                        <strong className="dash-mono">{req.model_name}</strong>
                        <small>{req.provider_name}</small>
                      </td>
                      <td><span className={`tag ${statusPillClass(req.status)}`}>{req.status}</span></td>
                      <td className="readout">{req.input_tokens}/{req.output_tokens}</td>
                      <td className="readout">{req.latency_ms !== null ? `${req.latency_ms} ms` : '—'}</td>
                      <td className="readout">{formatInrCost(req.cost, req.currency)}</td>
                      <td className="dash-muted-cell">{formatDateTime(req.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
