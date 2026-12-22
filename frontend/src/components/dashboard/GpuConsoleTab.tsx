import { AlertCircle, Cpu, Flame, Layers, RefreshCw, Server, Thermometer, Wallet } from 'lucide-react'
import { motion } from 'framer-motion'
import { Tilt } from '../ui/Tilt'
import { InteractiveTelemetryGraph, type TelemetryPoint, type TimeRange } from './InteractiveTelemetryGraph'
import type { GpuConsoleData } from '../../lib/adminConsoleService'

interface GpuConsoleTabProps {
  data: GpuConsoleData | null
  loading: boolean
  error: string | null
  timeRange: TimeRange
  onTimeRangeChange: (range: TimeRange) => void
  onRetry: () => void
}

function formatInr(amount: number | null | undefined, digits = 0): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return '—'
  return `₹${amount.toLocaleString('en-IN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`
}

function formatMoney(amount: number | null | undefined, currency: string, digits = 0): string {
  if (currency === 'INR') return formatInr(amount, digits)
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return '—'
  return `${currency} ${amount.toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: Math.max(digits, 4) })}`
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

function RealSparkline({
  points,
  pick,
  flat = false,
}: {
  points: TelemetryPoint[]
  pick: (p: TelemetryPoint) => number | null | undefined
  flat?: boolean
}) {
  // Buckets without a sample are skipped rather than drawn as 0.
  const values = points.map(pick).filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
  const path = flat ? null : buildSparklinePath(values)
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
  if (s === 'running' || s === 'active' || s === 'available' || s === 'healthy' || s === 'completed') {
    return 'tag--emerald'
  }
  if (s === 'failed' || s === 'critical' || s === 'error' || s === 'cancelled' || s === 'unavailable') {
    return 'tag--danger'
  }
  return 'tag--clay'
}

export default function GpuConsoleTab({
  data,
  loading,
  error,
  timeRange,
  onTimeRangeChange,
  onRetry,
}: GpuConsoleTabProps) {
  if (loading && !data) {
    return (
      <div className="dash-console-state glass" role="status" aria-live="polite">
        <RefreshCw size={18} className="spin" />
        <span>Loading real GPU deployments, capacity, hardware telemetry, and cost ledger...</span>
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

  const { kpis, live_hardware: hw, telemetry_points: pts, deployments, providers, rentals, warnings } = data

  const totalCapRatio = Math.max(kpis.total_capacity_gpus, kpis.occupied_gpus, 1)
  const occupiedPct = Math.min(100, Math.round((kpis.occupied_gpus / totalCapRatio) * 100))
  const availablePct = Math.min(100 - occupiedPct, Math.round((kpis.available_gpus / totalCapRatio) * 100))
  const maintPct = Math.min(100 - occupiedPct - availablePct, Math.round((kpis.maintenance_gpus / totalCapRatio) * 100))

  const hasLiveSensors =
    hw.status === 'online' ||
    kpis.avg_utilization_pct !== null ||
    kpis.avg_vram_pct !== null ||
    kpis.avg_temperature_c !== null

  const vramDisplay =
    hw.used_vram_gb !== null && hw.total_vram_gb !== null
      ? `${hw.used_vram_gb}/${hw.total_vram_gb} GB`
      : kpis.avg_vram_pct !== null
        ? `${kpis.avg_vram_pct}%`
        : 'Unsupported'

  return (
    <div className="dash-console-tab-body" role="tabpanel" aria-label="GPU Admin Console">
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

      {/* ── 1. Top 4 Real KPI Cards ───────────────────────────── */}
      <motion.section
        className="dash-stats-row"
        aria-label="GPU Console Key Performance Indicators"
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35 }}
      >
        <Tilt max={5} className="dash-stat-tilt">
          <div className="dash-stat-card glass glass--lift">
            <div className="dash-stat-head">
              <span className="dash-stat-label engrave">GPU Deployments</span>
              <Cpu size={14} className="dash-stat-icon" />
            </div>
            <div className="dash-stat-value readout">{kpis.active_deployments}</div>
            <div className="dash-stat-sub">
              {kpis.running_deployments} running · {kpis.provisioning_deployments} provisioning · {kpis.total_deployments} ran in {timeRange}
            </div>
            <RealSparkline points={pts} pick={(p) => p.activeNodes} />
          </div>
        </Tilt>

        <Tilt max={5} className="dash-stat-tilt">
          <div className="dash-stat-card glass glass--lift">
            <div className="dash-stat-head">
              <span className="dash-stat-label engrave">GPU Capacity (Avail / Total)</span>
              <Server size={14} className="dash-stat-icon" />
            </div>
            <div className="dash-stat-value readout">
              {kpis.available_gpus} / {kpis.total_capacity_gpus}
            </div>
            <div className="dash-stat-sub">
              {kpis.occupied_gpus} occupied ·{' '}
              {kpis.capacity_utilization_pct !== null ? `${kpis.capacity_utilization_pct}% allocated` : 'no listed capacity'} ·{' '}
              {kpis.maintenance_gpus} maint
            </div>
            <RealSparkline points={pts} pick={(p) => p.utilization} />
          </div>
        </Tilt>

        <Tilt max={5} className="dash-stat-tilt">
          <div className="dash-stat-card glass glass--lift">
            <div className="dash-stat-head">
              <span className="dash-stat-label engrave">VRAM &amp; Temperature</span>
              <Thermometer size={14} className="dash-stat-icon" />
            </div>
            <div className="dash-stat-value readout" style={{ fontSize: hasLiveSensors ? undefined : '1.15rem' }}>
              {vramDisplay}
            </div>
            <div className="dash-stat-sub">
              {hasLiveSensors ? (
                <>
                  Util {kpis.avg_utilization_pct !== null ? `${kpis.avg_utilization_pct}%` : 'Unsupported'} · Temp{' '}
                  {kpis.avg_temperature_c !== null ? `${kpis.avg_temperature_c}°C` : 'Unsupported'}
                </>
              ) : (
                <span>Hardware telemetry unavailable ({hw.status === 'no_devices' ? 'no live GPUs detected' : 'offline'})</span>
              )}
            </div>
            <RealSparkline points={pts} pick={(p) => p.temperature} flat={!hasLiveSensors} />
          </div>
        </Tilt>

        <Tilt max={5} className="dash-stat-tilt">
          <div className="dash-stat-card glass glass--lift">
            <div className="dash-stat-head">
              <span className="dash-stat-label engrave">GPU Billing · {timeRange}</span>
              <Wallet size={14} className="dash-stat-icon" />
            </div>
            <div className="dash-stat-value readout">{formatInr(kpis.total_gpu_cost_inr)}</div>
            <div className="dash-stat-sub">
              {kpis.total_rentals} ledger entries · {formatInr(kpis.active_hourly_spend_inr)}/hr current burn
            </div>
            <RealSparkline points={pts} pick={(p) => p.spend} />
          </div>
        </Tilt>
      </motion.section>

      {/* ── 2. Capacity & Provider Summary Bar ────────────────── */}
      <section className="dash-panel-card glass dash-capacity-strip" aria-label="Cluster Capacity Allocation">
        <div className="dash-capacity-head">
          <div>
            <span className="dash-panel-title" style={{ fontSize: '0.84rem' }}>
              Cluster Capacity Allocation &amp; Provider Health
            </span>
            <small className="dash-muted-copy">
              {kpis.active_providers} active of {kpis.total_providers} registered datacenter providers ·{' '}
              {hw.nodes.length} live hardware sensor{hw.nodes.length === 1 ? '' : 's'}
            </small>
          </div>
          <div className="dash-capacity-legend">
            <span><i className="dot dot--occupied" /> Occupied ({kpis.occupied_gpus})</span>
            <span><i className="dot dot--available" /> Available ({kpis.available_gpus})</span>
            <span><i className="dot dot--maint" /> Paused/Maint ({kpis.maintenance_gpus})</span>
          </div>
        </div>
        <div className="dash-capacity-bar" role="img" aria-label={`Occupied ${occupiedPct}%, Available ${availablePct}%, Maintenance ${maintPct}%`}>
          {occupiedPct > 0 && <div className="dash-cap-seg dash-cap-seg--occupied" style={{ width: `${occupiedPct}%` }} />}
          {availablePct > 0 && <div className="dash-cap-seg dash-cap-seg--available" style={{ width: `${availablePct}%` }} />}
          {maintPct > 0 && <div className="dash-cap-seg dash-cap-seg--maint" style={{ width: `${maintPct}%` }} />}
        </div>
      </section>

      {/* ── 3. GPU Telemetry & Hourly Spend Graph ─────────────── */}
      <section className="dash-middle-row">
        <InteractiveTelemetryGraph
          dataSource="live"
          data={{ [timeRange]: pts }}
          timeRange={timeRange}
          onTimeRangeChange={onTimeRangeChange}
          defaultMetric="spend"
          availableMetrics={['spend', 'utilization', 'vram', 'temperature']}
          loading={loading}
          unavailable={Boolean(error && !pts.length)}
          title={`GPU Fleet Telemetry · Last ${timeRange}`}
          subtitle="Time-weighted deployment burn rate (₹/hr) and non-mock hardware health samples"
          emptyMessage="No GPU hardware telemetry snapshots or active deployments recorded in this time window."
          slaLabel={kpis.total_providers > 0 ? `${kpis.active_providers}/${kpis.total_providers} Providers Active` : null}
        />
      </section>

      {/* ── 4. Active & Recent GPU Deployments Table ──────────── */}
      <section aria-label="GPU Deployments">
        <div className="dash-section-title-bar">
          <span className="engrave" style={{ fontSize: '0.74rem', letterSpacing: '0.12em' }}>
            GPU Deployments
          </span>
          <span className="tag tag--emerald" style={{ fontSize: '0.68rem' }}>
            {kpis.active_deployments} Active / {kpis.total_deployments} in {timeRange}
          </span>
        </div>

        {deployments.length === 0 ? (
          <div className="dash-console-empty glass">
            <Cpu size={18} />
            <span>No GPU deployments ran in the last {timeRange}.</span>
          </div>
        ) : (
          <div className="dash-deployments-list">
            <div className="dash-deploy-header dash-deploy-header--6" role="row">
              <span>Deployment</span>
              <span>Model / Workload</span>
              <span>GPU</span>
              <span>Region</span>
              <span>Status</span>
              <span style={{ textAlign: 'right' }}>Rate / Hour</span>
            </div>
            {deployments.slice(0, 12).map((dep) => (
              <div key={dep.id} className="dash-deploy-row dash-deploy-row--6 glass glass--lift">
                <div className="dash-deploy-name">
                  <span
                    className={`dash-deploy-dot ${
                      dep.status === 'running' ? 'dash-deploy-dot--running' : 'dash-deploy-dot--provisioning'
                    }`}
                  />
                  <span style={{ fontWeight: 600 }}>{dep.name}</span>
                </div>
                <div className="dash-deploy-model">{dep.model_name}</div>
                <div>
                  <span className="dash-deploy-gpu-badge">{dep.gpu_model}</span>
                </div>
                <div className="dash-muted-cell">{dep.region}</div>
                <div className="dash-deploy-status">
                  <span className={`tag ${statusPillClass(dep.status)}`}>{dep.status}</span>
                </div>
                <div className="dash-deploy-price readout">{formatMoney(dep.hourly_rate, dep.currency)}/hr</div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ── 5. Node Hardware Health & Provider Status ─────────── */}
      <div className="dash-console-split">
        <section className="dash-panel-card glass dash-console-card" aria-label="Live Hardware Nodes">
          <div className="dash-panel-card-head">
            <div>
              <h3 className="dash-panel-title">Live GPU Node Telemetry</h3>
              <small className="dash-muted-copy">Real-time utilization, VRAM &amp; thermal probes (non-mock)</small>
            </div>
            <span className={`tag ${hw.status === 'online' ? 'tag--emerald' : 'tag--clay'}`}>
              {hw.status === 'online' ? `${hw.nodes.length} Live` : hw.status === 'no_devices' ? 'No Live Devices' : 'Probe Unavailable'}
            </span>
          </div>

          {hw.nodes.length === 0 ? (
            <div className="dash-console-empty-inline">
              <Flame size={16} />
              <span>
                {hw.error
                  ? `GPU health probe unavailable: ${hw.error}`
                  : 'No live GPU hardware collectors are attached on this host.'}
              </span>
            </div>
          ) : (
            <div className="dash-console-table-wrap">
              <table className="dash-console-table">
                <thead>
                  <tr>
                    <th>GPU / Node</th>
                    <th>Util</th>
                    <th>VRAM</th>
                    <th>Temp</th>
                    <th>Health</th>
                  </tr>
                </thead>
                <tbody>
                  {hw.nodes.map((node) => (
                    <tr key={node.gpu_id}>
                      <td>
                        <strong>{node.name}</strong>
                        <small>{node.vendor}</small>
                      </td>
                      <td className="readout">
                        {node.gpu_utilization_pct !== null ? `${node.gpu_utilization_pct}%` : 'Unsupported'}
                      </td>
                      <td className="readout">
                        {node.memory_used_mb !== null && node.memory_total_mb !== null
                          ? `${(node.memory_used_mb / 1024).toFixed(1)}/${(node.memory_total_mb / 1024).toFixed(1)} GB`
                          : node.memory_utilization_pct !== null
                            ? `${node.memory_utilization_pct}%`
                            : 'Unsupported'}
                      </td>
                      <td className="readout">
                        {node.temperature_c !== null ? `${node.temperature_c}°C` : 'Unsupported'}
                      </td>
                      <td>
                        <span className={`tag ${statusPillClass(node.health_status)}`}>
                          {node.health_status}
                          {node.health_score !== null ? ` (${Math.round(node.health_score)})` : ''}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="dash-panel-card glass dash-console-card" aria-label="Provider Health Overview">
          <div className="dash-panel-card-head">
            <div>
              <h3 className="dash-panel-title">Datacenter Provider Health</h3>
              <small className="dash-muted-copy">Operational status &amp; allocated cluster capacity</small>
            </div>
            <span className="tag tag--emerald">{providers.length} Providers</span>
          </div>

          {providers.length === 0 ? (
            <div className="dash-console-empty-inline">
              <Layers size={16} />
              <span>No active datacenter providers registered in Supabase.</span>
            </div>
          ) : (
            <div className="dash-console-table-wrap">
              <table className="dash-console-table">
                <thead>
                  <tr>
                    <th>Provider</th>
                    <th>Region</th>
                    <th>Capacity</th>
                    <th>Onboarding</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {providers.slice(0, 10).map((p) => (
                    <tr key={p.id}>
                      <td><strong>{p.name}</strong></td>
                      <td>{p.region}</td>
                      <td className="readout">{p.total_gpus} GPUs ({p.listing_count} listings)</td>
                      <td><span className={`tag ${statusPillClass(p.onboarding_status)}`}>{p.onboarding_status}</span></td>
                      <td><span className={`tag ${statusPillClass(p.status)}`}>{p.status}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {/* ── 6. GPU Rentals & Costs Ledger ─────────────────────── */}
      <section className="dash-panel-card glass dash-console-card" aria-label="GPU Rentals and Cost Ledger">
        <div className="dash-panel-card-head">
          <div>
            <h3 className="dash-panel-title">GPU Rentals &amp; Cost Ledger</h3>
            <small className="dash-muted-copy">Rental orders and metered GPU usage (not billed via an order) in the last {timeRange}</small>
          </div>
          <span className="tag tag--emerald readout">{formatInr(kpis.total_gpu_cost_inr, 2)} in {timeRange}</span>
        </div>

        {rentals.length === 0 ? (
          <div className="dash-console-empty-inline">
            <Wallet size={16} />
            <span>No GPU rental orders or metered usage in the last {timeRange}.</span>
          </div>
        ) : (
          <div className="dash-console-table-wrap">
            <table className="dash-console-table">
              <thead>
                <tr>
                  <th>Order #</th>
                  <th>Resource</th>
                  <th>Provider</th>
                  <th>Duration</th>
                  <th>Status</th>
                  <th>Recorded</th>
                  <th style={{ textAlign: 'right' }}>Cost</th>
                </tr>
              </thead>
              <tbody>
                {rentals.slice(0, 15).map((r) => (
                  <tr key={r.id}>
                    <td className="dash-mono">{r.order_number}</td>
                    <td><strong>{r.item_name}</strong></td>
                    <td>{r.provider_name}</td>
                    <td className="readout">{r.duration_minutes !== null ? `${r.duration_minutes} min` : '—'}</td>
                    <td><span className={`tag ${statusPillClass(r.status)}`}>{r.status}</span></td>
                    <td className="dash-muted-cell">{formatDateTime(r.created_at)}</td>
                    <td className="readout" style={{ textAlign: 'right' }}>{formatMoney(r.total_cost, r.currency, 2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
