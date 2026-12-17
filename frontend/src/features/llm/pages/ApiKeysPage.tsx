import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { ArrowLeft, KeyRound, Plus, ShieldCheck, Trash2 } from 'lucide-react'
import { Button } from '../../../components/ui/Button'
import { usePageMeta } from '../../../lib/hooks'
import { INFERENCE_API_BASE } from '../../../lib/apiConfig'
import {
  createBackendApiKey,
  fetchBackendApiKeys,
  revokeBackendApiKey,
  type BackendApiKey,
  type GeneratedApiKeyResponse,
} from '../../../lib/apiKeyService'
import { announceNotificationsChanged } from '../../customer/data/serviceClients'
import { CopyButton } from '../../customer/ui/controls'
import { ConfirmDialog, Dialog } from '../../customer/ui/Dialog'
import { LLM_PORTAL_PATH } from '../paths'
import '../../customer/styles/customer.css'

const NAME_MAX = 100 // backend APIKeyCreateRequest.name max_length

const fmtDate = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'

const isActive = (k: BackendApiKey) => k.is_active && !k.revoked_at

/**
 * The customer's Inferxe API keys (/api/v1/api-keys, Cognito session). Each key authenticates external apps on the
 * unified gateway (/api/v1/chat/completions); the server stores only its SHA-256 hash, so the secret is shown once.
 */
export default function ApiKeysPage() {
  usePageMeta('API Keys · LLM Portal', 'One key for every model and provider on Inferxe.')
  const [keys, setKeys] = useState<BackendApiKey[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)

  const [createOpen, setCreateOpen] = useState(false)
  const [name, setName] = useState('')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)

  // The secret lives only in this state while the reveal dialog is open.
  const [revealed, setRevealed] = useState<GeneratedApiKeyResponse | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)

  const [revokeTarget, setRevokeTarget] = useState<BackendApiKey | null>(null)
  const [revoking, setRevoking] = useState(false)
  const [revokeError, setRevokeError] = useState<string | null>(null)

  const load = useCallback(async () => {
    const res = await fetchBackendApiKeys()
    if (res.ok) {
      setKeys(res.keys ?? [])
      setLoadError(null)
    } else {
      setLoadError(res.error ?? 'Your API keys could not be loaded.')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const submitCreate = async (e: FormEvent) => {
    e.preventDefault()
    const trimmed = name.trim()
    if (!trimmed) return setCreateError('Give the key a name so you can recognise it later.')
    if (trimmed.length > NAME_MAX) return setCreateError(`Use ${NAME_MAX} characters or fewer.`)
    setCreating(true)
    setCreateError(null)
    const res = await createBackendApiKey(trimmed, 'live')
    setCreating(false)
    if (!res.ok || !res.data) return setCreateError(res.error ?? 'The API key could not be created.')
    setCreateOpen(false)
    setAcknowledged(false)
    setRevealed(res.data)
    announceNotificationsChanged()
    setNotice({ tone: 'success', text: `API key "${res.data.name}" created.` })
    void load()
  }

  const confirmRevoke = async () => {
    if (!revokeTarget) return
    setRevoking(true)
    setRevokeError(null)
    const res = await revokeBackendApiKey(revokeTarget.id)
    setRevoking(false)
    if (!res.ok) return setRevokeError(res.error ?? 'The API key could not be revoked.')
    setNotice({ tone: 'success', text: `API key "${revokeTarget.name}" revoked.` })
    setRevokeTarget(null)
    announceNotificationsChanged()
    void load()
  }

  const openCreate = () => {
    setName('')
    setCreateError(null)
    setCreateOpen(true)
  }

  const example = `curl ${INFERENCE_API_BASE || 'https://<inferxe-api>'}/api/v1/chat/completions \\
  -H "Authorization: Bearer $INFERXE_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "auto", "messages": [{"role": "user", "content": "Hello"}]}'`

  return (
    <div className="llm-page">
      <header className="llm-page-header">
        <div className="llm-page-header__main">
          <h1 className="llm-page-header__title">API Keys</h1>
          <p className="llm-page-header__sub">
            One key for every model and provider on Inferxe. Use it from your own apps with the OpenAI-compatible API.
          </p>
        </div>
        <Link to={LLM_PORTAL_PATH} className="llm-backlink">
          <ArrowLeft size={15} aria-hidden /> Back to overview
        </Link>
      </header>

      {notice ? (
        <div className={`llm-alert llm-alert--${notice.tone}`} role={notice.tone === 'error' ? 'alert' : 'status'}>
          {notice.text}
        </div>
      ) : null}

      <section className="llm-panel llm-page-card" aria-labelledby="llm-keys-title">
        <header className="llm-page-card__head">
          <div>
            <h2 id="llm-keys-title" className="llm-page-card__title">
              <KeyRound size={17} aria-hidden /> Your keys
            </h2>
            <p className="llm-page-card__sub">Requests made with a key are billed to your account. Revoke a key you no longer use.</p>
          </div>
          <Button size="sm" icon={<Plus aria-hidden />} onClick={openCreate}>
            Create API key
          </Button>
        </header>

        {loadError && !keys ? (
          <div className="chat-notice chat-notice--bad" role="alert">
            {loadError}{' '}
            <button type="button" className="llm-backlink" onClick={() => void load()}>
              Try again
            </button>
          </div>
        ) : !keys ? (
          <p className="dim">Loading your API keys…</p>
        ) : keys.length === 0 ? (
          <div className="llm-empty llm-empty--inline">
            <KeyRound aria-hidden />
            <strong>You have no API keys.</strong>
            <p className="dim">Create one to call Inferxe models from your own applications.</p>
          </div>
        ) : (
          <div className="cx-table-wrap">
            <table className="cx-table">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Key</th>
                  <th scope="col">Created</th>
                  <th scope="col">Last used</th>
                  <th scope="col">Status</th>
                  <th scope="col"><span className="cx-sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {keys.map((k) => (
                  <tr key={k.id} className={isActive(k) ? undefined : 'dim'}>
                    <td>{k.name}</td>
                    <td><code>{k.key_prefix}…</code></td>
                    <td>{fmtDate(k.created_at)}</td>
                    <td>{k.last_used_at ? fmtDate(k.last_used_at) : 'Never'}</td>
                    <td>
                      <span className={`llm-pill${isActive(k) ? ' llm-pill--ok' : ''}`}>{isActive(k) ? 'Active' : 'Revoked'}</span>
                    </td>
                    <td>
                      {isActive(k) ? (
                        <Button
                          size="sm"
                          variant="glass"
                          icon={<Trash2 aria-hidden />}
                          aria-label={`Revoke ${k.name}`}
                          onClick={() => {
                            setRevokeError(null)
                            setRevokeTarget(k)
                          }}
                        >
                          Revoke
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <pre className="cx-code"><code>{example}</code></pre>
      </section>

      <Dialog
        open={createOpen}
        title="Create API key"
        description="Name the key after where it will be used, for example “Production backend”."
        onClose={() => setCreateOpen(false)}
        dismissible={!creating}
      >
        <form onSubmit={submitCreate} className="cx-form" noValidate>
          <div className="llm-field">
            <label htmlFor="llm-key-name">Key name</label>
            <input
              id="llm-key-name"
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={NAME_MAX}
              autoComplete="off"
              placeholder="Production backend"
              data-autofocus
            />
          </div>
          {createError ? <p className="cx-form-error" role="alert">{createError}</p> : null}
          <div className="cx-dialog__foot cx-dialog__foot--inline">
            <Button type="button" variant="glass" onClick={() => setCreateOpen(false)} disabled={creating}>
              Cancel
            </Button>
            <Button type="submit" disabled={creating}>
              {creating ? 'Creating…' : 'Create key'}
            </Button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={revealed !== null}
        title="Copy your new API key"
        description="This is the only time the full key is shown. Inferxe stores only a hash, so it cannot be recovered later."
        onClose={() => setRevealed(null)}
        dismissible={acknowledged}
        footer={
          <Button onClick={() => setRevealed(null)} disabled={!acknowledged}>
            Done
          </Button>
        }
      >
        {revealed ? (
          <div className="cx-stack">
            <div className="cx-secret">
              <code className="cx-secret__value" aria-label="New API key">{revealed.api_key}</code>
              <CopyButton text={revealed.api_key} label="Copy key" />
            </div>
            <label className="cx-check">
              <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} />
              <span>
                <ShieldCheck size={15} aria-hidden="true" /> I have stored this key somewhere safe
              </span>
            </label>
          </div>
        ) : null}
      </Dialog>

      <ConfirmDialog
        open={revokeTarget !== null}
        title={`Revoke “${revokeTarget?.name ?? ''}”?`}
        description="Requests using this key will be rejected immediately. This cannot be undone."
        confirmLabel="Revoke key"
        busy={revoking}
        error={revokeError}
        onConfirm={() => void confirmRevoke()}
        onCancel={() => setRevokeTarget(null)}
      />
    </div>
  )
}
