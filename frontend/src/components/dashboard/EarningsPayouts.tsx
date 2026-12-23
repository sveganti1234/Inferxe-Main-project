import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { ArrowDownToLine, CircleDollarSign, TrendingUp, Wallet } from 'lucide-react'
import { adminRequest } from '../../lib/userStore'
import { INFERENCE_API_BASE, apiErrorDetail, getAuthHeaders } from '../../lib/apiConfig'

/** Admin Earnings & Payouts: real GPU and LLM earnings from GET /api/admin/data/earnings (backend/api/adminEarningsApi.js). */

type GpuRow = {
  month: string; provider_id: string | null; provider_name: string | null; gpu_model: string
  gross: number; awaiting: number; runs: number; run_seconds: number; billed_seconds: number
}
type LlmRow = {
  month: string; model: string; upstream: string; requests: number; failed: number
  input_tokens: number; output_tokens: number; exec_ms: number; revenue: number; margin: number
}
type Rate = { listing_id: string; name: string; gpu_model: string; provider_name: string | null; hourly_price: number; status: string }
type Settlement = {
  id: string; settlement_no: string; portal: 'gpu' | 'llm'; provider_id: string; provider_name: string | null; period_start: string
  gross: number; platform_fee: number; net: number; status: 'pending' | 'paid'; paid_at: string | null
}
type Earnings = {
  fee_rate: number; gpu: GpuRow[]; llm: LlmRow[]; gpu_rates: Rate[]; providers: { id: string; name: string }[]
  settlements: Settlement[]; settlements_ready: boolean; warnings: string[]
}
type Tab = 'all' | 'gpu' | 'llm'
/** One integrated model, from GET /api/v1/admin/llm/models on the inference service. */
type CatalogModel = { id: string; provider: string | null; enabled: boolean; free: boolean; input_inr_per_1m: number | null; output_inr_per_1m: number | null }
type ModelRow = Omit<LlmRow, 'month'> & { catalog: CatalogModel | null }

/** Free: the router serves it at no charge. Unpriced: Inferxe charges nothing for it yet (NVIDIA). Paid: everything else. */
export function modelKind(m: CatalogModel | null, id: string): 'Free' | 'Unpriced' | 'Paid' | '—' {
  if (m?.free || id.endsWith(':free')) return 'Free'
  if (!m) return '—'
  return m.provider === 'nvidia' || (!m.input_inr_per_1m && !m.output_inr_per_1m) ? 'Unpriced' : 'Paid'
}

/** Usage summed per model over the period, plus every integrated model that has none, so unused models still show. */
export function modelRows(usage: LlmRow[], catalog: CatalogModel[], only = ''): ModelRow[] {
  const byId = new Map<string, ModelRow>()
  const catalogById = new Map(catalog.map((m) => [m.id, m]))
  for (const r of usage) {
    const row = byId.get(r.model) ?? { model: r.model, upstream: r.upstream, requests: 0, failed: 0, input_tokens: 0, output_tokens: 0, exec_ms: 0, revenue: 0, margin: 0, catalog: catalogById.get(r.model) ?? null }
    row.requests += r.requests; row.failed += r.failed; row.input_tokens += r.input_tokens; row.output_tokens += r.output_tokens
    row.exec_ms += r.exec_ms; row.revenue += r.revenue; row.margin += r.margin
    byId.set(r.model, row)
  }
  for (const m of catalog) {
    if (!byId.has(m.id) && (!only || m.id === only)) {
      byId.set(m.id, { model: m.id, upstream: m.provider ?? '—', requests: 0, failed: 0, input_tokens: 0, output_tokens: 0, exec_ms: 0, revenue: 0, margin: 0, catalog: m })
    }
  }
  return [...byId.values()].sort((a, b) => b.revenue - a.revenue || b.requests - a.requests || a.model.localeCompare(b.model))
}

const UNATTRIBUTED = '__none__'
const sum = <T,>(rows: T[], pick: (row: T) => number) => rows.reduce((total, row) => total + Number(pick(row) || 0), 0)
const inr = (value: number, digits = 2) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value)
const count = (value: number) => new Intl.NumberFormat('en-IN').format(value)
const monthLabel = (month: string) =>
  new Date(`${month.slice(0, 7)}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' })

export function duration(seconds: number) {
  const s = Math.round(seconds)
  if (s < 60) return `${s}s`
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h ? `${h}h ${m}m` : `${m}m ${s % 60}s`
}

/** Per-second, per-minute and per-hour prices from the configured hourly rate, so all three agree. */
export function timeRates(hourly: number) {
  return { perSecond: hourly / 3600, perMinute: hourly / 60, perHour: hourly }
}

function Metric({ label, value, icon, note }: { label: string; value: string; icon: ReactNode; note?: string }) {
  return (
    <div className="mw-metric">
      <div className="mw-metric-top"><span>{label}</span><span className="mw-icon-box">{icon}</span></div>
      <strong>{value}</strong>
      {note && <p className="mw-muted" style={{ margin: '6px 0 0', fontSize: '0.72rem' }}>{note}</p>}
    </div>
  )
}

export default function EarningsPayouts() {
  const [data, setData] = useState<Earnings | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [tab, setTab] = useState<Tab>('all')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [provider, setProvider] = useState('')
  const [gpuModel, setGpuModel] = useState('')
  const [llmModel, setLlmModel] = useState('')
  const [busy, setBusy] = useState('')
  const [newProvider, setNewProvider] = useState('')
  const [newMonth, setNewMonth] = useState('')
  const [catalog, setCatalog] = useState<CatalogModel[]>([])
  const [catalogError, setCatalogError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    fetch(`${INFERENCE_API_BASE}/api/v1/admin/llm/models`, { credentials: 'include', cache: 'no-store', headers: getAuthHeaders(), signal: controller.signal })
      .then(async (res) => {
        const body = await res.json().catch(() => null)
        if (!res.ok) throw new Error(apiErrorDetail(body, `The model list returned HTTP ${res.status}.`))
        setCatalog(Array.isArray(body?.models) ? body.models : [])
      })
      .catch((err) => { if (!controller.signal.aborted) setCatalogError(err instanceof Error ? err.message : 'The model list is unavailable.') })
    return () => controller.abort()
  }, [])

  const load = useCallback(async () => {
    setError('')
    try {
      const query = new URLSearchParams()
      if (from) query.set('from', from)
      if (to) query.set('to', to)
      setData((await adminRequest(`/earnings${query.toString() ? `?${query}` : ''}`)) as unknown as Earnings)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Earnings could not be loaded.')
    }
  }, [from, to])

  useEffect(() => { void load() }, [load])

  const feeRate = data?.fee_rate ?? 0.12
  const gpu = useMemo(() => (data?.gpu ?? []).filter((r) =>
    (!provider || (provider === UNATTRIBUTED ? r.provider_id === null : r.provider_id === provider)) && (!gpuModel || r.gpu_model === gpuModel),
  ), [data, provider, gpuModel])
  const llm = useMemo(() => (data?.llm ?? []).filter((r) => !llmModel || r.model === llmModel), [data, llmModel])
  const settlements = useMemo(() => (data?.settlements ?? []).filter((s) =>
    (!provider || s.provider_id === provider) && (!from || s.period_start.slice(0, 7) >= from.slice(0, 7)) && (!to || s.period_start.slice(0, 7) <= to.slice(0, 7)),
  ), [data, provider, from, to])

  const gpuGross = sum(gpu, (r) => r.gross)
  const gpuFee = Math.round(gpuGross * feeRate * 100) / 100
  const gpuNet = gpuGross - gpuFee
  const pendingPayout = sum(settlements.filter((s) => s.status === 'pending'), (s) => s.net)
  const paidPayout = sum(settlements.filter((s) => s.status === 'paid'), (s) => s.net)
  const llmRevenue = sum(llm, (r) => r.revenue)
  const llmMargin = sum(llm, (r) => r.margin)

  const months = useMemo(() => {
    const byMonth = new Map<string, { gpu: number; llm: number }>()
    for (const r of tab === 'llm' ? [] : gpu) byMonth.set(r.month, { gpu: (byMonth.get(r.month)?.gpu ?? 0) + r.gross, llm: byMonth.get(r.month)?.llm ?? 0 })
    for (const r of tab === 'gpu' ? [] : llm) byMonth.set(r.month, { gpu: byMonth.get(r.month)?.gpu ?? 0, llm: (byMonth.get(r.month)?.llm ?? 0) + r.revenue })
    return [...byMonth.entries()].sort(([a], [b]) => b.localeCompare(a))
  }, [gpu, llm, tab])

  const providerOptions = data?.providers ?? []
  const gpuModels = [...new Set((data?.gpu ?? []).map((r) => r.gpu_model))].sort()
  const llmModels = [...new Set([...(data?.llm ?? []).map((r) => r.model), ...catalog.map((m) => m.id)])].sort()
  const models = useMemo(() => modelRows(llm, catalog, llmModel), [llm, catalog, llmModel])
  const freeRequests = sum(models.filter((m) => modelKind(m.catalog, m.model) === 'Free'), (m) => m.requests + m.failed)

  async function createSettlement(e: FormEvent) {
    e.preventDefault()
    setBusy('create')
    setNotice('')
    try {
      await adminRequest('/earnings/settlements', { method: 'POST', body: JSON.stringify({ provider_id: newProvider, month: newMonth }) })
      setNotice('Settlement created.')
      await load()
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'The settlement could not be created.')
    } finally {
      setBusy('')
    }
  }

  async function markPaid(s: Settlement) {
    if (!window.confirm(`Mark ${s.settlement_no} as paid? This records ${inr(s.net)} as sent to ${s.provider_name ?? 'the provider'}.`)) return
    setBusy(s.id)
    setNotice('')
    try {
      await adminRequest(`/earnings/settlements/${encodeURIComponent(s.id)}/paid`, { method: 'POST' })
      setNotice(`${s.settlement_no} marked as paid.`)
      await load()
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'The settlement could not be updated.')
    } finally {
      setBusy('')
    }
  }

  const share = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : '—')

  return (
    <>
      <div className="mw-toolbar">
        <div>
          <h2>Earnings & Payouts</h2>
          <p>GPU marketplace earnings and provider payouts, and LLM inference revenue, from billed usage.</p>
        </div>
      </div>

      <div className="mw-filter-bar" role="tablist" aria-label="Earnings portal">
        {(['all', 'gpu', 'llm'] as const).map((t) => (
          <button key={t} type="button" role="tab" aria-selected={tab === t} className={`mw-filter-pill ${tab === t ? 'is-active' : ''}`} onClick={() => setTab(t)}>
            {t === 'all' ? 'All Earnings' : t === 'gpu' ? 'GPU Earnings' : 'LLM Earnings'}
          </button>
        ))}
      </div>

      <div className="mw-filter-bar" style={{ flexWrap: 'wrap' }}>
        <label className="mw-muted">From <input className="mw-select" type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} aria-label="From date" /></label>
        <label className="mw-muted">To <input className="mw-select" type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} aria-label="To date" /></label>
        {tab !== 'llm' && (
          <>
            <select className="mw-select" value={provider} onChange={(e) => setProvider(e.target.value)} aria-label="Provider">
              <option value="">All providers</option>
              {providerOptions.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              <option value={UNATTRIBUTED}>Unattributed</option>
            </select>
            <select className="mw-select" value={gpuModel} onChange={(e) => setGpuModel(e.target.value)} aria-label="GPU">
              <option value="">All GPUs</option>
              {gpuModels.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          </>
        )}
        {tab !== 'gpu' && (
          <select className="mw-select" value={llmModel} onChange={(e) => setLlmModel(e.target.value)} aria-label="Model">
            <option value="">All models</option>
            {llmModels.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        )}
      </div>

      {error && <p role="alert" className="mw-info-box">{error}</p>}
      {data?.warnings.map((w) => <p key={w} role="status" className="mw-info-box">{w}</p>)}
      {!data && !error && <p className="mw-muted">Loading earnings…</p>}

      {data && (
        <>
          <div className="mw-stat-grid">
            {tab === 'all' && (
              <>
                <Metric label="Total Gross Earnings" value={inr(gpuGross + llmRevenue)} icon={<CircleDollarSign />} note={`GPU ${inr(gpuGross)} · LLM ${inr(llmRevenue)}`} />
                <Metric label="Total Platform Fees" value={inr(gpuFee + llmMargin)} icon={<TrendingUp />} note={`GPU ${Math.round(feeRate * 100)}% ${inr(gpuFee)} · LLM margin ${inr(llmMargin)} (est.)`} />
                <Metric label="Total Net Payout" value={inr(gpuNet)} icon={<Wallet />} note="Owed to GPU providers; LLM has no provider payouts" />
                <Metric label="Pending Payout" value={inr(pendingPayout)} icon={<ArrowDownToLine />} note={`Completed ${inr(paidPayout)}`} />
              </>
            )}
            {tab === 'gpu' && (
              <>
                <Metric label="Gross Earnings" value={inr(gpuGross)} icon={<CircleDollarSign />} note={`Awaiting billing ${inr(sum(gpu, (r) => r.awaiting))}`} />
                <Metric label={`Platform Fee (${Math.round(feeRate * 100)}%)`} value={inr(gpuFee)} icon={<TrendingUp />} />
                <Metric label="Net Provider Earnings" value={inr(gpuNet)} icon={<Wallet />} note={`${count(sum(gpu, (r) => r.runs))} runs · ${duration(sum(gpu, (r) => r.run_seconds))} used`} />
                <Metric label="Pending Payout" value={inr(pendingPayout)} icon={<ArrowDownToLine />} note={`Completed ${inr(paidPayout)}`} />
              </>
            )}
            {tab === 'llm' && (
              <>
                <Metric label="Inference Revenue" value={inr(llmRevenue)} icon={<CircleDollarSign />} note="Customer price, commission included" />
                <Metric label="Inferxe Margin (est.)" value={inr(llmMargin)} icon={<TrendingUp />} note="At the current commission rates" />
                <Metric label="Upstream Cost (est.)" value={inr(llmRevenue - llmMargin)} icon={<Wallet />} note="Paid to Groq, OpenRouter, … by invoice" />
                <Metric label="Inference Requests" value={count(sum(llm, (r) => r.requests))} icon={<ArrowDownToLine />} note={`${count(freeRequests)} to free models · ${duration(sum(llm, (r) => r.exec_ms) / 1000)} execution time`} />
              </>
            )}
          </div>

          <div className="mw-panel">
            <div className="mw-panel-head"><h3>Monthly Earnings</h3><span className="mw-muted">UTC months</span></div>
            <div className="mw-table-wrap">
              <table className="mw-table">
                <thead>
                  <tr>
                    <th>Month</th>
                    {tab !== 'llm' && <th>GPU Gross</th>}
                    {tab !== 'gpu' && <th>LLM Revenue</th>}
                    {tab === 'all' && <><th>Total</th><th>GPU / LLM share</th></>}
                  </tr>
                </thead>
                <tbody>
                  {months.length === 0 && <tr><td colSpan={5} className="mw-muted">No earnings in this period.</td></tr>}
                  {months.map(([month, m]) => (
                    <tr key={month}>
                      <td><strong>{monthLabel(month)}</strong></td>
                      {tab !== 'llm' && <td>{inr(m.gpu)}</td>}
                      {tab !== 'gpu' && <td>{inr(m.llm, 4)}</td>}
                      {tab === 'all' && <><td>{inr(m.gpu + m.llm)}</td><td>{share(m.gpu, m.gpu + m.llm)} / {share(m.llm, m.gpu + m.llm)}</td></>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {tab !== 'llm' && (
            <div className="mw-panel">
              <div className="mw-panel-head"><h3>GPU Earnings by Provider</h3><span className="mw-muted">Billed GPU time</span></div>
              <div className="mw-table-wrap">
                <table className="mw-table">
                  <thead><tr><th>Month</th><th>Provider</th><th>GPU</th><th>Runs</th><th>Usage</th><th>Billed time</th><th>Gross</th><th>Platform fee</th><th>Net</th><th>Awaiting billing</th></tr></thead>
                  <tbody>
                    {gpu.length === 0 && <tr><td colSpan={10} className="mw-muted">No GPU usage in this period.</td></tr>}
                    {[...gpu].sort((a, b) => b.month.localeCompare(a.month)).map((r) => {
                      const fee = Math.round(r.gross * feeRate * 100) / 100
                      return (
                        <tr key={`${r.month}|${r.provider_id}|${r.gpu_model}`}>
                          <td>{monthLabel(r.month)}</td>
                          <td>{r.provider_name ?? <span className="mw-muted" title="The deployment is not linked to a marketplace listing">Unattributed</span>}</td>
                          <td>{r.gpu_model}</td>
                          <td>{count(r.runs)}</td>
                          <td>{duration(r.run_seconds)}</td>
                          <td>{duration(r.billed_seconds)}</td>
                          <td>{inr(r.gross)}</td>
                          <td>{inr(fee)}</td>
                          <td>{inr(r.gross - fee)}</td>
                          <td>{inr(r.awaiting)}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              <p className="mw-footnote">Unattributed: GPU time from deployments that are not linked to a marketplace listing, so no provider can be paid for it yet.</p>
            </div>
          )}

          {tab === 'gpu' && (
            <div className="mw-panel">
              <div className="mw-panel-head"><h3>GPU Pricing</h3><span className="mw-muted">From each listing's hourly rate</span></div>
              <div className="mw-table-wrap">
                <table className="mw-table">
                  <thead><tr><th>Listing</th><th>Provider</th><th>Status</th><th>Per second</th><th>Per minute</th><th>Per hour</th></tr></thead>
                  <tbody>
                    {data.gpu_rates.length === 0 && <tr><td colSpan={6} className="mw-muted">No GPU listings.</td></tr>}
                    {data.gpu_rates.map((r) => {
                      const t = timeRates(r.hourly_price)
                      return (
                        <tr key={r.listing_id}>
                          <td><strong>{r.name}</strong> <span className="mw-muted">{r.gpu_model}</span></td>
                          <td>{r.provider_name ?? <span className="mw-muted">—</span>}</td>
                          <td>{r.status}</td>
                          <td>{inr(t.perSecond, 4)}</td>
                          <td>{inr(t.perMinute)}</td>
                          <td>{inr(t.perHour)}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              <p className="mw-footnote">Customers are charged per second of use with a one-hour minimum per run (billing policy, migration 027), so billed time can exceed usage.</p>
            </div>
          )}

          {tab !== 'gpu' && (
            <div className="mw-panel">
              <div className="mw-panel-head"><h3>LLM Earnings by Model</h3><span className="mw-muted">Every integrated model · billed per token</span></div>
              {catalogError && <p role="status" className="mw-footnote" style={{ paddingTop: 12 }}>Only models with requests are listed: {catalogError}</p>}
              <div className="mw-table-wrap">
                <table className="mw-table">
                  <thead><tr><th>Model</th><th>Upstream</th><th>Type</th><th>Price in / out (per 1M tokens)</th><th>Status</th><th>Requests</th><th>Failed</th><th>Tokens in / out</th><th>Execution time</th><th>Revenue</th><th>Margin (est.)</th></tr></thead>
                  <tbody>
                    {models.length === 0 && <tr><td colSpan={11} className="mw-muted">No LLM models or requests.</td></tr>}
                    {models.map((r) => {
                      const kind = modelKind(r.catalog, r.model)
                      return (
                        <tr key={r.model}>
                          <td><strong>{r.model}</strong></td>
                          <td>{r.upstream}</td>
                          <td>{kind === 'Free' ? <span className="mw-status mw-status--active">Free</span> : kind === 'Unpriced' ? <span className="mw-status mw-status--pending" title="Inferxe charges nothing for this model yet">Unpriced</span> : kind}</td>
                          <td>{r.catalog && kind === 'Paid' ? `${inr(r.catalog.input_inr_per_1m ?? 0)} / ${inr(r.catalog.output_inr_per_1m ?? 0)}` : kind === 'Paid' || kind === '—' ? '—' : `${inr(0)} / ${inr(0)}`}</td>
                          <td>{r.catalog ? <span className={`mw-status mw-status--${r.catalog.enabled ? 'active' : 'inactive'}`}>{r.catalog.enabled ? 'Enabled' : 'Disabled'}</span> : <span className="mw-muted" title="Has recorded requests but is no longer in the model list">Removed</span>}</td>
                          <td>{count(r.requests)}</td>
                          <td>{count(r.failed)}</td>
                          <td>{count(r.input_tokens)} / {count(r.output_tokens)}</td>
                          <td>{duration(r.exec_ms / 1000)}</td>
                          <td>{inr(r.revenue, 4)}</td>
                          <td>{inr(r.margin, 4)}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              <p className="mw-footnote">Free models earn nothing for anyone; Unpriced models (NVIDIA) are not charged yet. LLM requests are billed per token, so per-second prices do not apply; execution time is shown for reference. Margin is estimated from today's commission rates, as the platform fee per request is not stored. Customer prices include Inferxe's commission.</p>
            </div>
          )}

          {tab !== 'llm' && (
            <div className="mw-panel">
              <div className="mw-panel-head"><h3>Payout History</h3><span className="mw-muted">Provider settlements</span></div>
              {!data.settlements_ready ? (
                <p className="mw-footnote" style={{ paddingTop: 14 }}>Settlements are not set up yet: database migration 047 is not applied.</p>
              ) : (
                <>
                  <form className="mw-filter-bar" style={{ padding: '12px 18px', flexWrap: 'wrap' }} onSubmit={createSettlement}>
                    <select className="mw-select" value={newProvider} onChange={(e) => setNewProvider(e.target.value)} aria-label="Settlement provider" required>
                      <option value="">Provider…</option>
                      {providerOptions.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                    <input className="mw-select" type="month" value={newMonth} onChange={(e) => setNewMonth(e.target.value)} aria-label="Settlement month" required />
                    <button type="submit" className="mw-primary" disabled={busy === 'create'}>Create GPU settlement</button>
                  </form>
                  {notice && <p role="status" className="mw-footnote">{notice}</p>}
                  <div className="mw-table-wrap">
                    <table className="mw-table">
                      <thead><tr><th>Settlement ID</th><th>Portal</th><th>Provider</th><th>Billing Period</th><th>Gross Inflow</th><th>Platform Fee</th><th>Net Disbursed</th><th>Status</th><th>Payment Date</th><th>Action</th></tr></thead>
                      <tbody>
                        {settlements.length === 0 && <tr><td colSpan={10} className="mw-muted">No settlements yet.</td></tr>}
                        {settlements.map((s) => (
                          <tr key={s.id}>
                            <td><strong>{s.settlement_no}</strong></td>
                            <td>{s.portal.toUpperCase()}</td>
                            <td>{s.provider_name ?? '—'}</td>
                            <td>{monthLabel(s.period_start)}</td>
                            <td>{inr(Number(s.gross))}</td>
                            <td>{inr(Number(s.platform_fee))}</td>
                            <td>{inr(Number(s.net))}</td>
                            <td><span className={`mw-status mw-status--${s.status}`}>{s.status === 'paid' ? 'Paid' : 'Pending'}</span></td>
                            <td>{s.paid_at ? new Date(s.paid_at).toLocaleDateString('en-IN') : '—'}</td>
                            <td>
                              {s.status === 'pending' ? (
                                <button type="button" className="mw-secondary" style={{ padding: '4px 10px', fontSize: '0.75rem' }} disabled={busy === s.id} onClick={() => void markPaid(s)}>
                                  Mark Paid
                                </button>
                              ) : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="mw-footnote">A settlement covers one provider's billed GPU time for one ended month, with the {Math.round(feeRate * 100)}% platform fee taken off. Only a superadmin can create or pay one.</p>
                </>
              )}
            </div>
          )}

          {tab === 'llm' && (
            <p className="mw-footnote">LLM has no provider payouts: upstream vendors are paid by invoice, outside this page.</p>
          )}
        </>
      )}
    </>
  )
}
