/**
 * Capacity tab of the GPU health dashboard: admin capacity overrides (migration 048) per live GPU offer.
 * Rows come from GET /api/v1/gpu/offerings joined with GET /api/admin/capacity-overrides on
 * (provider_id, base gpu_id, region); every change is saved first and the row then shows what the server stored.
 * Superadmins change status; other admins only view.
 */
import { useCallback, useEffect, useState } from 'react'
import { getPortalRole, getSession } from '../../lib/authStore'
import {
  buildCapacityRows,
  CAPACITY_STATUSES,
  fetchCapacityOfferings,
  fetchCapacityOverride,
  fetchCapacityOverrides,
  saveCapacityStatus,
  type CapacityOverrideHistoryEntry,
  type CapacityRow,
  type CapacityStatus,
} from '../../lib/capacityOverridesApi'

const LABEL: Record<CapacityStatus, string> = { available: 'Available', paused: 'Paused', maintenance: 'Maintenance' }
const ACTION: Record<CapacityStatus, string> = { available: 'Set Available', paused: 'Pause', maintenance: 'Set Maintenance' }
const COLOR: Record<CapacityStatus, string> = { available: '#34d399', paused: '#fbbf24', maintenance: '#f87171' }

const card = {
  backgroundColor: 'var(--cx-card-a, var(--cx-panel))',
  border: '1px solid var(--cx-border)',
  borderRadius: '12px',
} as const

const button = (active = false) =>
  ({
    padding: '6px 12px',
    borderRadius: '7px',
    border: '1px solid var(--cx-border)',
    backgroundColor: active ? 'rgba(16, 185, 129, 0.16)' : 'rgba(255,255,255,0.04)',
    color: active ? 'var(--cx-accent)' : 'var(--cx-text)',
    fontSize: '12px',
    fontWeight: 600,
    cursor: 'pointer',
  }) as const

function when(iso: string | null | undefined): string {
  if (!iso) return '-'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString()
}

type Pending = { key: string; status: CapacityStatus; reason: string }
type Notice = { tone: 'success' | 'error'; text: string }

export function GpuCapacityPanel() {
  const canEdit = getPortalRole(getSession()?.user?.role) === 'superadmin'
  const [rows, setRows] = useState<CapacityRow[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [offeringsWarning, setOfferingsWarning] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [pending, setPending] = useState<Pending | null>(null)
  const [savingKey, setSavingKey] = useState<string | null>(null)
  const [historyKey, setHistoryKey] = useState<string | null>(null)
  const [history, setHistory] = useState<CapacityOverrideHistoryEntry[] | null>(null)
  const [historyError, setHistoryError] = useState<string | null>(null)

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true)
    const [offerings, overrides] = await Promise.all([fetchCapacityOfferings(signal), fetchCapacityOverrides(signal)])
    if (signal?.aborted) return
    if (!overrides.ok) {
      setLoadError(overrides.error)
      setRows([])
    } else {
      setLoadError(null)
      setOfferingsWarning(offerings.ok ? null : `Live GPU offerings could not be loaded (${offerings.error}); only saved overrides are shown.`)
      setRows(buildCapacityRows(offerings.ok ? offerings.offerings : [], overrides.overrides))
    }
    setLoading(false)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])

  const loadHistory = async (row: CapacityRow) => {
    if (historyKey === row.key) {
      setHistoryKey(null)
      return
    }
    setHistoryKey(row.key)
    setHistory(null)
    setHistoryError(null)
    if (!row.override) {
      setHistory([])
      return
    }
    const res = await fetchCapacityOverride(row.override.id)
    if (res.ok) setHistory(res.history)
    else setHistoryError(res.error)
  }

  const confirm = async (row: CapacityRow) => {
    if (!pending) return
    setSavingKey(row.key)
    const res = await saveCapacityStatus(row, pending.status, pending.reason.trim() || null)
    setSavingKey(null)
    setPending(null)
    if (res.ok) {
      setNotice({ tone: 'success', text: `${row.gpu_model} (${row.provider_name}, ${row.region}) is now ${LABEL[pending.status]}.` })
    } else if (res.status === 409) {
      setNotice({ tone: 'error', text: `${res.error} The row was reloaded with the saved state.` })
    } else {
      setNotice({ tone: 'error', text: `Capacity was not changed: ${res.error}` })
    }
    // Always reload: the rows show only what the database holds (including after a 409 conflict).
    await load()
    if (historyKey === row.key) setHistoryKey(null)
  }

  const counts = CAPACITY_STATUSES.map((s) => rows.filter((r) => r.status === s).length)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      {notice && (
        <div
          role={notice.tone === 'error' ? 'alert' : 'status'}
          style={{
            padding: '10px 14px',
            borderRadius: '10px',
            backgroundColor: notice.tone === 'error' ? 'rgba(239, 68, 68, 0.12)' : 'rgba(16, 185, 129, 0.12)',
            border: `1px solid ${notice.tone === 'error' ? 'rgba(239, 68, 68, 0.3)' : 'rgba(16, 185, 129, 0.3)'}`,
            color: notice.tone === 'error' ? '#f87171' : '#34d399',
            fontSize: '13px',
          }}
        >
          {notice.text}
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '16px' }}>
        {[
          { label: 'GPU Offers', value: rows.length, color: 'var(--cx-text)' },
          { label: 'Available', value: counts[0], color: COLOR.available },
          { label: 'Paused', value: counts[1], color: COLOR.paused },
          { label: 'Under Maintenance', value: counts[2], color: COLOR.maintenance },
        ].map((stat) => (
          <div key={stat.label} style={{ ...card, padding: '18px 20px' }}>
            <div style={{ fontSize: '12px', color: 'var(--cx-text-3)', fontWeight: 600 }}>{stat.label}</div>
            <div style={{ fontSize: '26px', fontWeight: 700, color: stat.color, marginTop: '8px' }}>{stat.value}</div>
          </div>
        ))}
      </div>

      <div style={{ ...card, padding: '20px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', gap: '12px' }}>
          <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 600, color: 'var(--cx-text)' }}>Capacity Allocation by GPU Offer</h3>
          <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
            <span style={{ fontSize: '12px', color: 'var(--cx-text-3)' }}>
              {canEdit ? 'Paused and maintenance offers cannot be rented.' : 'View only: a Super Admin changes capacity.'}
            </span>
            <button type="button" style={button()} onClick={() => void load()} disabled={loading}>
              Refresh
            </button>
          </div>
        </div>

        {offeringsWarning && (
          <div role="status" style={{ fontSize: '12px', color: '#fbbf24', marginBottom: '12px' }}>
            {offeringsWarning}
          </div>
        )}

        {loading && rows.length === 0 ? (
          <div style={{ padding: '24px 0', textAlign: 'center', fontSize: '13px', color: 'var(--cx-text-3)' }}>Loading GPU capacity…</div>
        ) : loadError ? (
          <div role="alert" style={{ padding: '24px 0', textAlign: 'center', fontSize: '13px', color: '#f87171' }}>
            GPU capacity could not be loaded: {loadError}
          </div>
        ) : rows.length === 0 ? (
          <div style={{ padding: '24px 0', textAlign: 'center', fontSize: '13px', color: 'var(--cx-text-3)' }}>
            No GPU offers are listed by the enabled providers.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {rows.map((row) => {
              const isPending = pending?.key === row.key
              return (
                <div
                  key={row.key}
                  data-testid={`capacity-row-${row.key}`}
                  style={{ padding: '14px', borderRadius: '10px', border: '1px solid var(--cx-border)', backgroundColor: 'rgba(255,255,255,0.02)' }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', marginBottom: '6px', fontSize: '13px' }}>
                    <span style={{ color: 'var(--cx-text)', fontWeight: 600 }}>
                      {row.gpu_model} · {row.provider_name} · {row.region}
                      {!row.offered && <span style={{ color: 'var(--cx-text-3)', fontWeight: 500 }}> (not currently offered)</span>}
                    </span>
                    <span style={{ color: COLOR[row.status], fontWeight: 600 }}>{LABEL[row.status]}</span>
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--cx-text-3)', marginBottom: '10px' }}>
                    {row.override
                      ? `Reason: ${row.override.reason || 'none given'} · Updated ${when(row.override.updated_at)} by ${row.override.updated_by || 'unknown'} · v${row.override.version}`
                      : 'No override: available as offered by the provider.'}
                  </div>

                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    {canEdit &&
                      CAPACITY_STATUSES.map((status) => (
                        <button
                          key={status}
                          type="button"
                          style={button(row.status === status)}
                          disabled={row.status === status || savingKey !== null}
                          onClick={() => setPending({ key: row.key, status, reason: '' })}
                        >
                          {ACTION[status]}
                        </button>
                      ))}
                    <button type="button" style={button(historyKey === row.key)} onClick={() => void loadHistory(row)}>
                      {historyKey === row.key ? 'Hide history' : 'History'}
                    </button>
                  </div>

                  {isPending && pending && (
                    <div style={{ marginTop: '10px', display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                      <label style={{ fontSize: '12px', color: 'var(--cx-text-3)' }}>
                        Reason for {LABEL[pending.status]} (optional){' '}
                        <input
                          type="text"
                          maxLength={1000}
                          value={pending.reason}
                          onChange={(e) => setPending({ ...pending, reason: e.target.value })}
                          style={{ padding: '5px 8px', borderRadius: '6px', border: '1px solid var(--cx-border)', background: 'transparent', color: 'var(--cx-text)' }}
                        />
                      </label>
                      <button type="button" style={button(true)} disabled={savingKey !== null} onClick={() => void confirm(row)}>
                        {savingKey === row.key ? 'Saving…' : `Confirm ${LABEL[pending.status]}`}
                      </button>
                      <button type="button" style={button()} disabled={savingKey !== null} onClick={() => setPending(null)}>
                        Cancel
                      </button>
                    </div>
                  )}

                  {historyKey === row.key && (
                    <div style={{ marginTop: '10px', fontSize: '12px', color: 'var(--cx-text-3)' }}>
                      {historyError ? (
                        <span role="alert" style={{ color: '#f87171' }}>History could not be loaded: {historyError}</span>
                      ) : history === null ? (
                        'Loading history…'
                      ) : history.length === 0 ? (
                        'No capacity changes have been recorded for this offer.'
                      ) : (
                        <ul aria-label="Capacity history" style={{ margin: 0, paddingLeft: '18px' }}>
                          {history.map((h) => (
                            <li key={h.id}>
                              {when(h.changed_at)}: {h.previous_status ? `${LABEL[h.previous_status]} → ` : ''}
                              {LABEL[h.new_status]} by {h.changed_by || 'unknown'}
                              {h.reason ? ` (${h.reason})` : ''}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

export default GpuCapacityPanel
