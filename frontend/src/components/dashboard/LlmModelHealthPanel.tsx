/**
 * Model Health tab of the LLM health dashboard: latest persisted health per model (GET /api/v1/llm/health/models),
 * a per-model history (GET /models/history) and an on-demand model check (POST /check?include_models=true).
 * Model checks use the provider's model listing only; no paid chat probe is triggered from here.
 */
import { Fragment, useCallback, useEffect, useState } from 'react'
import {
  fetchLlmModelHealth,
  fetchLlmModelHealthHistory,
  runLlmHealthCheck,
  type LlmModelHealthSummary,
} from '../../lib/llmHealthApi'

const STATUS_COLOR: Record<string, string> = {
  healthy: '#34d399',
  degraded: '#fbbf24',
  unhealthy: '#f87171',
}

const card = {
  backgroundColor: 'var(--cx-surface, #0f1612)',
  border: '1px solid var(--cx-border, rgba(255,255,255,0.08))',
  borderRadius: '14px',
  padding: '18px 20px',
} as const

const cell = { padding: '8px 10px', borderBottom: '1px solid var(--cx-border)', textAlign: 'left' as const, fontSize: '13px' }

function when(iso?: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString()
}

function Status({ status }: { status: string }) {
  const s = (status || 'unknown').toLowerCase()
  return <span style={{ color: STATUS_COLOR[s] || 'var(--cx-text-3)', fontWeight: 600 }}>{s.charAt(0).toUpperCase() + s.slice(1)}</span>
}

const modelKey = (m: Pick<LlmModelHealthSummary, 'provider_id' | 'model_id'>) => `${m.provider_id}/${m.model_id}`

export function LlmModelHealthPanel() {
  const [models, setModels] = useState<LlmModelHealthSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  const [historyFor, setHistoryFor] = useState<string | null>(null)
  const [history, setHistory] = useState<LlmModelHealthSummary[] | null>(null)
  const [historyError, setHistoryError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetchLlmModelHealth()
      setModels(res.items)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load model health.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const runModelCheck = async () => {
    if (checking) return
    setChecking(true)
    setNotice(null)
    try {
      const res = await runLlmHealthCheck({ include_models: true, persist_history: true })
      setNotice(
        res.persisted === false
          ? res.persistence_warning || 'Model check completed, but saving history failed.'
          : `Model check completed: ${res.models.length} model(s) checked.`,
      )
      await load()
      setHistoryFor(null)
    } catch (err) {
      setNotice(null)
      setError(err instanceof Error ? err.message : 'Failed to run the model check.')
    } finally {
      setChecking(false)
    }
  }

  const toggleHistory = async (m: LlmModelHealthSummary) => {
    const key = modelKey(m)
    if (historyFor === key) {
      setHistoryFor(null)
      return
    }
    setHistoryFor(key)
    setHistory(null)
    setHistoryError(null)
    try {
      const res = await fetchLlmModelHealthHistory({ provider_id: m.provider_id, model_id: m.model_id, limit: 20 })
      setHistory(res.items)
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : 'Failed to load history.')
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div style={{ ...card, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
        <div>
          <h3 style={{ margin: 0, fontSize: '16px', color: 'var(--cx-text)' }}>Model Health</h3>
          <p style={{ margin: '4px 0 0', fontSize: '12px', color: 'var(--cx-text-3)' }}>
            Each model is checked against its provider&apos;s model listing. No paid inference is run.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void runModelCheck()}
          disabled={checking}
          style={{ padding: '8px 14px', borderRadius: '8px', border: '1px solid var(--cx-border)', background: 'rgba(16,185,129,0.12)', color: 'var(--cx-accent, #10b981)', fontWeight: 600, cursor: 'pointer' }}
        >
          {checking ? 'Checking models…' : 'Check models'}
        </button>
      </div>

      {notice && <div role="status" style={{ fontSize: '13px', color: '#34d399' }}>{notice}</div>}
      {error && <div role="alert" style={{ fontSize: '13px', color: '#f87171' }}>{error}</div>}

      <div style={card}>
        {loading && models.length === 0 ? (
          <div style={{ fontSize: '13px', color: 'var(--cx-text-3)' }}>Loading model health…</div>
        ) : models.length === 0 ? (
          <div style={{ fontSize: '13px', color: 'var(--cx-text-3)' }}>No model health has been recorded yet. Run “Check models”.</div>
        ) : (
          <table aria-label="Model health" style={{ width: '100%', borderCollapse: 'collapse', color: 'var(--cx-text)' }}>
            <thead>
              <tr>
                {['Model', 'Provider', 'Status', 'Score', 'Latency', 'Checked', ''].map((h) => (
                  <th key={h} style={{ ...cell, color: 'var(--cx-text-3)', fontWeight: 600 }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {models.map((m) => {
                const key = modelKey(m)
                return (
                  <Fragment key={key}>
                    <tr data-testid={`model-row-${key}`}>
                      <td style={cell}>
                        <strong>{m.display_name || m.model_id}</strong>
                        {m.display_name && m.display_name !== m.model_id && (
                          <div style={{ fontSize: '11px', color: 'var(--cx-text-3)' }}>{m.model_id}</div>
                        )}
                      </td>
                      <td style={cell}>{m.provider_id}</td>
                      <td style={cell}><Status status={m.status} /></td>
                      <td style={cell}>{m.score ?? '—'}</td>
                      <td style={cell}>{m.latency_ms != null ? `${Math.round(m.latency_ms)} ms` : '—'}</td>
                      <td style={cell}>{when(m.checked_at)}</td>
                      <td style={cell}>
                        <button type="button" onClick={() => void toggleHistory(m)} style={{ fontSize: '12px', cursor: 'pointer' }}>
                          {historyFor === key ? 'Hide history' : 'History'}
                        </button>
                      </td>
                    </tr>
                    {historyFor === key && (
                      <tr>
                        <td colSpan={7} style={{ ...cell, color: 'var(--cx-text-3)' }}>
                          {historyError ? (
                            <span role="alert" style={{ color: '#f87171' }}>History could not be loaded: {historyError}</span>
                          ) : history === null ? (
                            'Loading history…'
                          ) : (
                            <ul aria-label={`History of ${m.model_id}`} style={{ margin: 0, paddingLeft: '18px' }}>
                              {history.map((h) => (
                                <li key={h.id || h.checked_at || ''}>
                                  {when(h.checked_at)}: <Status status={h.status} /> · score {h.score ?? '—'}
                                  {h.latency_ms != null ? ` · ${Math.round(h.latency_ms)} ms` : ''}
                                  {h.errors.length ? ` · ${h.errors.join('; ')}` : ''}
                                </li>
                              ))}
                            </ul>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}

export default LlmModelHealthPanel
