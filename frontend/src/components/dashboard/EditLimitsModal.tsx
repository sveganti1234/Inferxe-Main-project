import { useState, type FormEvent } from 'react'
import { X } from 'lucide-react'
import { NO_RATE_LIMIT, RATE_LIMIT_PRESETS, setUserLimits } from '../../lib/userStore'
import type { UserRecord } from '../../types/dashboard'

/** Monthly spend and request rate limits of one customer. Sends only what changed: the customer is notified of each change. */
export function EditLimitsModal({ user, onClose, onSaved }: { user: UserRecord; onClose: () => void; onSaved: () => Promise<void> }) {
  const [spend, setSpend] = useState(user.monthlySpendLimit === null ? '' : String(user.monthlySpendLimit))
  const [rate, setRate] = useState(user.rateLimit || NO_RATE_LIMIT)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const rateOptions = [...new Set([user.rateLimit || NO_RATE_LIMIT, NO_RATE_LIMIT, ...RATE_LIMIT_PRESETS])]

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const monthlySpendLimit = spend === '' ? null : Number(spend)
    const changes = {
      ...(monthlySpendLimit !== user.monthlySpendLimit && { monthlySpendLimit }),
      ...(rate !== (user.rateLimit || NO_RATE_LIMIT) && { rateLimit: rate }),
    }
    if (!Object.keys(changes).length) return onClose()
    setSaving(true)
    setError(null)
    try {
      await setUserLimits(user.id, changes)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save the limits.')
      setSaving(false)
      return
    }
    await onSaved()
  }

  return (
    <div className="dash-modal-backdrop" onClick={saving ? undefined : onClose}>
      <form
        className="dash-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="edit-limits-title"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !saving) onClose()
        }}
        onSubmit={handleSubmit}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 16 }}>
          <div>
            <h3 id="edit-limits-title" style={{ margin: 0, fontSize: '1.1rem', color: 'var(--ink)' }}>Edit limits</h3>
            <div style={{ fontSize: '0.8rem', color: 'var(--ink-3)' }}>{user.fullName} · {user.email}</div>
          </div>
          <button type="button" className="dash-icon-btn" aria-label="Close" disabled={saving} onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="dash-field" style={{ marginBottom: 16 }}>
          <label htmlFor="edit-limits-spend" className="dash-label">
            <span>Monthly Spending Limit</span>
            <span className="dash-label__opt">INR (₹)</span>
          </label>
          <div className="dash-input-wrap">
            <span className="dash-input-prefix">₹</span>
            <input
              id="edit-limits-spend"
              type="number"
              min="0"
              max="999999999999"
              step="0.01"
              autoFocus
              className="dash-input dash-input-has-prefix"
              placeholder="No limit"
              value={spend}
              onChange={(e) => setSpend(e.target.value)}
            />
          </div>
          <span className="dash-field-hint">Leave empty for no limit. 0 blocks all paid usage.</span>
        </div>

        <div className="dash-field" style={{ marginBottom: 16 }}>
          <label htmlFor="edit-limits-rate" className="dash-label">
            <span>Rate Limit</span>
            <span className="dash-label__opt">Requests per minute</span>
          </label>
          <select id="edit-limits-rate" className="select" value={rate} onChange={(e) => setRate(e.target.value)}>
            {rateOptions.map((option) => (
              <option key={option} value={option}>{option === NO_RATE_LIMIT ? 'No limit' : option}</option>
            ))}
          </select>
          <span className="dash-field-hint">A new rate limit takes effect within a minute.</span>
        </div>

        {error && <p role="alert" style={{ color: 'var(--red)', fontSize: '0.82rem', margin: '0 0 12px' }}>{error}</p>}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
          <button type="button" className="dash-btn-secondary" disabled={saving} onClick={onClose}>Cancel</button>
          <button type="submit" className="dash-btn-primary" disabled={saving}>{saving ? 'Saving…' : 'Save limits'}</button>
        </div>
      </form>
    </div>
  )
}
