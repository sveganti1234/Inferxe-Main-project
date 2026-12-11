/**
 * SSH keys & notebooks.
 *
 * SSH keys are real records (8001 /api/v1/ssh-keys). Notebooks come in two kinds:
 *  - Simulated records (no GPU chosen): only data in the account; nothing to connect to.
 *  - GPU notebooks: a real GPU deployment running JupyterLab. "Open" asks the backend for a
 *    single-use link through the Inferxe notebook proxy, only once JupyterLab answered its readiness
 *    check. On the mock provider these stay simulated and never become ready.
 * The page never shows connection commands, raw Jupyter URLs or access tokens (the data adapter drops
 * them) and labels anything simulated as such.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { ExternalLink, FlaskConical, KeyRound, Play, Plus, RefreshCw, Square, SquareTerminal, Trash2 } from 'lucide-react'
import { usePageMeta } from '../../../lib/hooks'
import {
  NOTEBOOK_NAME_MAX,
  SSH_KEY_NAME_MAX,
  addSshKey,
  createNotebook,
  listNotebooks,
  listSshKeys,
  openNotebook,
  removeSshKey,
  rotateNotebookToken,
  runNotebookAction,
  validateSshPublicKey,
  type NotebookAction,
  type NotebookView,
  type SshKeyView,
} from '../data/developer'
import { CustomerApiError } from '../data/http'
import { formatDate, formatRelativeTime } from '../data/selectors'
import { fetchGpuOfferings, isNotebookCapableOffering, type GpuOffering } from '../data/serviceClients'
import { useAsyncResource, type AsyncResource } from '../data/useAsyncResource'
import { useCustomerWorkspace } from '../data/WorkspaceContext'
import { getSection } from '../navigation'
import { signOutToLogin } from '../shell/CustomerShell'
import { AvailabilityBadge } from '../ui/AvailabilityBadge'
import { CopyButton, Field, InlineStatus, Select, TextArea, TextInput } from '../ui/controls'
import { ConfirmDialog, Dialog } from '../ui/Dialog'
import { Button, Card, CardHeader, DataTable, Notice, PageHeader, StatusPill, type Column, type PillTone } from '../ui/primitives'
import { EmptyState, ErrorState, LoadingBlock } from '../ui/states'

const errorMessage = (err: unknown, fallback: string) => (err instanceof CustomerApiError ? err.message : fallback)

const STATUS_VIEW: Record<NotebookView['status'], { label: string; tone: PillTone }> = {
  starting: { label: 'Starting', tone: 'simulated' },
  running: { label: 'Running', tone: 'simulated' },
  stopped: { label: 'Stopped', tone: 'neutral' },
  failed: { label: 'Failed', tone: 'danger' },
  terminated: { label: 'Terminated', tone: 'neutral' },
  unknown: { label: 'Unknown', tone: 'neutral' },
}

function NotebookStatus({ notebook }: { notebook: NotebookView }) {
  const view = STATUS_VIEW[notebook.status]
  const active = notebook.status === 'running' || notebook.status === 'starting'
  // A real GPU notebook: 'Running' means JupyterLab answered; 'Starting' covers provisioning and JupyterLab start-up.
  const tone: PillTone = notebook.gpuBacked && !notebook.simulated
    ? notebook.status === 'running' ? 'success' : notebook.status === 'starting' ? 'info' : view.tone
    : view.tone
  return (
    <StatusPill tone={tone}>
      {view.label}
      {active && notebook.simulated ? ' (simulated)' : ''}
    </StatusPill>
  )
}

const newIdempotencyKey = () =>
  globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`

/* ───────────────────────── SSH keys ───────────────────────── */

function SshKeysCard({ keys, onChanged }: { keys: AsyncResource<SshKeyView[]>; onChanged: () => void }) {
  const [addOpen, setAddOpen] = useState(false)
  const [name, setName] = useState('')
  const [publicKey, setPublicKey] = useState('')
  const [adding, setAdding] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  const [target, setTarget] = useState<SshKeyView | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  const list = keys.state.data ?? []
  const loadError = keys.state.status === 'error' ? keys.state.error : null
  const keyProblem = publicKey.trim() ? validateSshPublicKey(publicKey) : null

  const openAdd = () => {
    setName('')
    setPublicKey('')
    setAddError(null)
    setAddOpen(true)
  }
  const closeAdd = () => {
    setAddOpen(false)
    setName('')
    setPublicKey('')
  }

  const submitAdd = async (e: FormEvent) => {
    e.preventDefault()
    if (!name.trim()) return setAddError('Give the key a name so you can recognise it later.')
    const problem = validateSshPublicKey(publicKey)
    if (problem) return setAddError(problem)
    setAdding(true)
    setAddError(null)
    try {
      await addSshKey(name, publicKey)
      closeAdd()
      keys.refresh()
      onChanged()
    } catch (err) {
      setAddError(errorMessage(err, 'The SSH key could not be added.'))
    } finally {
      setAdding(false)
    }
  }

  const confirmDelete = async () => {
    if (!target) return
    setDeleting(true)
    setDeleteError(null)
    try {
      await removeSshKey(target.id)
      setTarget(null)
      keys.refresh()
      onChanged()
    } catch (err) {
      setDeleteError(errorMessage(err, 'The SSH key could not be deleted.'))
    } finally {
      setDeleting(false)
    }
  }

  const columns: Column<SshKeyView>[] = [
    { key: 'name', header: 'Name', render: (k) => <span className="cx-keycell__name">{k.name}</span> },
    { key: 'type', header: 'Type', render: (k) => <StatusPill>{k.keyType}</StatusPill> },
    { key: 'fp', header: 'Fingerprint', render: (k) => <span className="cx-mono cx-fingerprint" title={k.fingerprint}>{k.fingerprint || '—'}</span> },
    { key: 'added', header: 'Added', render: (k) => formatDate(k.createdAt) },
    {
      key: 'actions',
      header: <span className="cx-sr-only">Actions</span>,
      numeric: true,
      render: (k) => (
        <Button variant="ghost" size="sm" onClick={() => { setDeleteError(null); setTarget(k) }} aria-label={`Delete SSH key ${k.name}`}>
          <Trash2 size={14} /> Delete
        </Button>
      ),
    },
  ]

  return (
    <>
      <Card flush aria-labelledby="cx-ssh-title">
        <div className="cx-card__pad">
          <CardHeader
            id="cx-ssh-title"
            title={<span className="cx-title-icon"><KeyRound size={17} aria-hidden="true" /> SSH keys</span>}
            description="Public keys registered to your account. Only public keys are accepted."
            action={
              <div className="cx-card__actions">
                <AvailabilityBadge availability="live" note="Real records in your account." />
                <Button variant="primary" size="sm" onClick={openAdd} disabled={loadError?.kind === 'unauthenticated'}>
                  <Plus size={15} /> Add SSH key
                </Button>
              </div>
            }
          />
        </div>
        {loadError && list.length === 0 ? (
          <ErrorState error={loadError} onRetry={keys.refresh} onSignIn={() => void signOutToLogin()} what="your SSH keys" compact />
        ) : keys.state.status === 'loading' && list.length === 0 ? (
          <div className="cx-card__pad"><LoadingBlock lines={3} label="Loading SSH keys" /></div>
        ) : (
          <DataTable
            caption="Your SSH keys"
            stackOnMobile
            columns={columns}
            rows={list}
            rowKey={(k) => k.id}
            empty={
              <EmptyState
                compact
                icon={<KeyRound size={24} />}
                title="No SSH keys yet"
                body="Add the public half of an SSH key pair (the .pub file). Never paste a private key."
                actions={<Button variant="primary" size="sm" onClick={openAdd}><Plus size={15} /> Add SSH key</Button>}
              />
            }
          />
        )}
      </Card>

      <Dialog open={addOpen} title="Add SSH key" description="Paste the contents of your public key file, for example ~/.ssh/id_ed25519.pub." onClose={closeAdd} dismissible={!adding}>
        <form className="cx-form" onSubmit={submitAdd} noValidate>
          <Field label="Key name" hint={`Up to ${SSH_KEY_NAME_MAX} characters, for example “work laptop”.`}>
            {({ inputId, describedBy }) => (
              <TextInput id={inputId} value={name} onChange={(e) => setName(e.target.value)} maxLength={SSH_KEY_NAME_MAX} autoComplete="off" aria-describedby={describedBy} data-autofocus placeholder="Work laptop" />
            )}
          </Field>
          <Field label="Public key" error={keyProblem} hint="Starts with ssh-ed25519, ssh-rsa or ecdsa-sha2-… Never paste a private key.">
            {({ inputId, describedBy, invalid }) => (
              <TextArea id={inputId} value={publicKey} onChange={(e) => setPublicKey(e.target.value)} rows={5} spellCheck={false} autoComplete="off" autoCapitalize="off" aria-describedby={describedBy} aria-invalid={invalid} placeholder="ssh-ed25519 AAAAC3Nza… you@laptop" />
            )}
          </Field>
          {addError ? <p className="cx-form-error" role="alert">{addError}</p> : null}
          <div className="cx-dialog__foot cx-dialog__foot--inline">
            <Button variant="ghost" onClick={closeAdd} disabled={adding}>Cancel</Button>
            <Button variant="primary" type="submit" disabled={adding || Boolean(keyProblem)}>{adding ? 'Adding…' : 'Add key'}</Button>
          </div>
        </form>
      </Dialog>

      <ConfirmDialog
        open={target !== null}
        title={`Delete SSH key “${target?.name ?? ''}”?`}
        description="The key is removed from your account. Anything that relied on it will no longer be able to use it."
        confirmLabel="Delete key"
        busy={deleting}
        error={deleteError}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setTarget(null)}
      />
    </>
  )
}

/* ───────────────────────── Notebooks (simulated) ───────────────────────── */

function offeringOptionValue(offering: GpuOffering): string {
  return `${offering.provider_id}:${offering.gpu_id}:${offering.region}`
}

function NotebooksCard({
  notebooks,
  sshKeys,
  onChanged,
}: {
  notebooks: AsyncResource<NotebookView[]>
  sshKeys: SshKeyView[]
  onChanged: () => void
}) {
  const [createOpen, setCreateOpen] = useState(false)
  const [name, setName] = useState('')
  const [sshKeyId, setSshKeyId] = useState('')
  const [selectedOfferingKey, setSelectedOfferingKey] = useState('') // '' = simulated record
  const [idempotencyKey, setIdempotencyKey] = useState(newIdempotencyKey)
  const attemptedSubmitRef = useRef(false)
  const [offerings, setOfferings] = useState<GpuOffering[]>([])
  const [offeringsLoading, setOfferingsLoading] = useState(false)
  const [offeringsError, setOfferingsError] = useState<string | null>(null)
  const [offeringsReloadNonce, setOfferingsReloadNonce] = useState(0)
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [rowBusy, setRowBusy] = useState<Record<string, NotebookAction | 'open' | 'rotate'>>({})
  const [rowMessage, setRowMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)
  const [terminateTarget, setTerminateTarget] = useState<NotebookView | null>(null)
  const [terminateError, setTerminateError] = useState<string | null>(null)
  const [rotateTarget, setRotateTarget] = useState<NotebookView | null>(null)
  const [rotateError, setRotateError] = useState<string | null>(null)
  const [revealedToken, setRevealedToken] = useState<{ notebookName: string; accessToken: string } | null>(null)

  const list = notebooks.state.data ?? []
  const loadError = notebooks.state.status === 'error' ? notebooks.state.error : null
  const keyName = (id: string | null) => (id === null ? 'None' : (sshKeys.find((k) => k.id === id)?.name ?? 'Deleted key'))

  // Poll every 10s while any GPU notebook is provisioning or starting; stop once none are launching.
  const hasLaunchingGpu = list.some((n) => n.gpuBacked && n.status === 'starting')
  const refreshNotebooks = notebooks.refresh
  useEffect(() => {
    if (!hasLaunchingGpu || loadError?.kind === 'unauthenticated') return
    const timer = window.setInterval(() => {
      refreshNotebooks()
    }, 10_000)
    return () => window.clearInterval(timer)
  }, [hasLaunchingGpu, loadError?.kind, refreshNotebooks])

  const selectedOffering = offerings.find((o) => offeringOptionValue(o) === selectedOfferingKey) ?? null

  useEffect(() => {
    if (!createOpen) return
    const controller = new AbortController()
    setOfferingsLoading(true)
    setOfferingsError(null)
    fetchGpuOfferings(controller.signal)
      .then((all) => {
        if (controller.signal.aborted) return
        const supported = all.filter(isNotebookCapableOffering)
        setOfferings(supported)
        setSelectedOfferingKey((current) =>
          current && !supported.some((o) => offeringOptionValue(o) === current) ? '' : current,
        )
      })
      .catch((err) => {
        if (controller.signal.aborted || (err as { name?: string })?.name === 'AbortError') return
        setOfferings([])
        setSelectedOfferingKey('')
        setOfferingsError(errorMessage(err, 'GPU offerings could not be loaded. You can retry or create a simulated record.'))
      })
      .finally(() => {
        if (!controller.signal.aborted) setOfferingsLoading(false)
      })
    return () => controller.abort()
  }, [createOpen, offeringsReloadNonce])

  const setBusyFor = useCallback((id: string, op: NotebookAction | 'open' | 'rotate' | null) => {
    setRowBusy((prev) => {
      if (op === null) {
        if (!(id in prev)) return prev
        const next = { ...prev }
        delete next[id]
        return next
      }
      return { ...prev, [id]: op }
    })
  }, [])

  // Rotate the idempotency key when inputs change after an earlier failed attempt so a modified
  // launch configuration never returns the previous attempt's notebook record.
  const resetKeyAfterEdit = () => {
    if (attemptedSubmitRef.current) {
      attemptedSubmitRef.current = false
      setIdempotencyKey(newIdempotencyKey())
    }
  }

  const openCreate = () => {
    setName('')
    setSshKeyId('')
    setSelectedOfferingKey('')
    attemptedSubmitRef.current = false
    setIdempotencyKey(newIdempotencyKey()) // one key per launch attempt: a network/5xx retry never launches a second GPU
    setCreateError(null)
    setCreateOpen(true)
  }

  const submitCreate = async (e: FormEvent) => {
    e.preventDefault()
    if (creating) return
    if (!name.trim()) return setCreateError('Give the notebook a name.')
    setCreating(true)
    setCreateError(null)
    attemptedSubmitRef.current = true
    const keyForAttempt = idempotencyKey
    try {
      const created = await createNotebook(
        name,
        sshKeyId || null,
        selectedOffering
          ? {
              gpuId: selectedOffering.gpu_id,
              providerId: selectedOffering.provider_id,
              region: selectedOffering.region,
              idempotencyKey: keyForAttempt,
            }
          : undefined,
      )
      attemptedSubmitRef.current = false
      setIdempotencyKey(newIdempotencyKey())
      if (created.status === 'failed') {
        setCreateError('The GPU notebook failed to launch. Try again.')
        notebooks.refresh()
        return
      }
      setCreateOpen(false)
      setRowMessage(
        selectedOffering
          ? { tone: 'success', text: 'GPU notebook launching. JupyterLab starts with the instance; Open becomes available once it is ready.' }
          : { tone: 'success', text: 'Simulated notebook record created. No GPU or Jupyter server was provisioned.' },
      )
      notebooks.refresh()
      onChanged()
    } catch (err) {
      // Rotate the key on 4xx refusals (invalid request, spent/ended key) so the next submit starts fresh;
      // keep the same key on 5xx/network errors so retrying attaches to any in-flight GPU launch.
      if (err instanceof CustomerApiError && err.status !== null && err.status < 500) {
        attemptedSubmitRef.current = false
        setIdempotencyKey(newIdempotencyKey())
      }
      setCreateError(errorMessage(err, selectedOffering ? 'The GPU notebook could not be launched.' : 'The notebook record could not be created.'))
    } finally {
      setCreating(false)
    }
  }

  const open = async (notebook: NotebookView) => {
    if (rowBusy[notebook.id]) return
    setRowMessage(null)
    // Open the tab inside the click so pop-up blockers allow it, then point it at the single-use link.
    const tab = window.open('', '_blank')
    if (tab) tab.opener = null
    setBusyFor(notebook.id, 'open')
    try {
      const url = await openNotebook(notebook.id)
      if (tab) tab.location.href = url
      else setRowMessage({ tone: 'error', text: 'Your browser blocked the new tab. Allow pop-ups for this site and try again.' })
    } catch (err) {
      tab?.close()
      setRowMessage({ tone: 'error', text: errorMessage(err, 'The notebook could not be opened.') })
      notebooks.refresh()
    } finally {
      setBusyFor(notebook.id, null)
    }
  }

  const act = async (action: NotebookAction, notebook: NotebookView) => {
    if (rowBusy[notebook.id]) return
    setBusyFor(notebook.id, action)
    setRowMessage(null)
    try {
      await runNotebookAction(action, notebook.id)
      setTerminateTarget((current) => (current?.id === notebook.id ? null : current))
      setRowMessage({
        tone: 'success',
        text: notebook.gpuBacked
          ? action === 'terminate'
            ? `“${notebook.name}” and its GPU instance were terminated.`
            : action === 'start'
              ? `“${notebook.name}” is starting. Open becomes available once JupyterLab is ready.`
              : `“${notebook.name}” was stopped. Its GPU instance is paused.`
          : action === 'terminate'
            ? `“${notebook.name}” was marked as terminated.`
            : `“${notebook.name}” was marked as ${action === 'start' ? 'running' : 'stopped'} (simulated). Nothing was started or stopped on real infrastructure.`,
      })
      notebooks.refresh()
      onChanged()
    } catch (err) {
      const message = errorMessage(err, `The notebook could not be ${action === 'terminate' ? 'terminated' : action === 'start' ? 'started' : 'stopped'}.`)
      if (action === 'terminate') setTerminateError(message)
      else setRowMessage({ tone: 'error', text: message })
    } finally {
      setBusyFor(notebook.id, null)
    }
  }

  const rotateToken = async (notebook: NotebookView) => {
    if (rowBusy[notebook.id]) return
    setBusyFor(notebook.id, 'rotate')
    setRotateError(null)
    setRowMessage(null)
    try {
      const accessToken = await rotateNotebookToken(notebook.id)
      setRotateTarget((current) => (current?.id === notebook.id ? null : current))
      setRevealedToken({ notebookName: notebook.name, accessToken })
      setRowMessage({
        tone: 'success',
        text: `Access token rotated for “${notebook.name}”. The previous token and active proxy sessions were invalidated.`,
      })
      notebooks.refresh()
    } catch (err) {
      setRotateError(errorMessage(err, 'The notebook access token could not be rotated.'))
      if (err instanceof CustomerApiError && (err.status === 404 || err.status === 409)) {
        notebooks.refresh()
      }
    } finally {
      setBusyFor(notebook.id, null)
    }
  }

  const columns: Column<NotebookView>[] = [
    { key: 'name', header: 'Notebook', render: (n) => <span className="cx-keycell__name">{n.name}</span> },
    { key: 'status', header: 'Status', render: (n) => <NotebookStatus notebook={n} /> },
    {
      key: 'profile',
      header: 'Profile label',
      render: (n) => <span title={n.gpuBacked ? 'The GPU this notebook runs on.' : 'A label stored on the record. No GPU is allocated.'}>{n.profileLabel}</span>,
    },
    { key: 'ssh', header: 'SSH key', render: (n) => keyName(n.sshKeyId) },
    { key: 'created', header: 'Created', render: (n) => formatDate(n.createdAt) },
    { key: 'active', header: 'Last active', render: (n) => (n.lastActiveAt ? formatRelativeTime(n.lastActiveAt) : '—') },
    {
      key: 'actions',
      header: <span className="cx-sr-only">Actions</span>,
      numeric: true,
      render: (n) => {
        const rowOp = rowBusy[n.id]
        const working = Boolean(rowOp)
        const suffix = n.gpuBacked ? '' : ' (simulated)'
        const canOpen = n.gpuBacked && n.status === 'running'
        const canRotateToken = n.gpuBacked && n.status !== 'terminated'
        const canStart = n.status === 'stopped' || (!n.gpuBacked && n.status === 'failed')
        const canStop = n.status === 'running' || (n.status === 'starting' && !n.isProvisioning)
        const canTerminate = n.status !== 'terminated'
        return (
          <div className="cx-row-actions">
            {n.gpuBacked ? (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void open(n)}
                  disabled={working || !canOpen}
                  aria-label={`Open ${n.name} in JupyterLab`}
                  title={canOpen ? 'Open JupyterLab in a new tab' : 'Available once JupyterLab is ready'}
                >
                  <ExternalLink size={14} /> {rowOp === 'open' ? 'Opening…' : 'Open'}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => { setRotateError(null); setRotateTarget(n) }}
                  disabled={working || !canRotateToken}
                  aria-label={`Rotate token for ${n.name}`}
                  title="Issue a new access token and invalidate the previous one"
                >
                  <KeyRound size={14} /> {rowOp === 'rotate' ? 'Rotating…' : 'Rotate token'}
                </Button>
              </>
            ) : null}
            <Button variant="ghost" size="sm" onClick={() => void act('start', n)} disabled={working || !canStart} aria-label={`Start ${n.name}${suffix}`}>
              <Play size={14} /> {rowOp === 'start' ? 'Starting…' : 'Start'}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void act('stop', n)} disabled={working || !canStop} aria-label={`Stop ${n.name}${suffix}`}>
              <Square size={13} /> {rowOp === 'stop' ? 'Stopping…' : 'Stop'}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => { setTerminateError(null); setTerminateTarget(n) }} disabled={working || !canTerminate} aria-label={`Terminate ${n.name}`}>
              <Trash2 size={14} />
            </Button>
          </div>
        )
      },
    },
  ]

  const gpuFieldHint = offeringsLoading
    ? 'Loading notebook-capable GPU offerings…'
    : offerings.length === 0 && !offeringsError
      ? 'No notebook-capable GPU offerings are currently available. You can still create a simulated record.'
      : 'Without a GPU the notebook is a simulated record. The server picks a provider that supports notebooks.'
  const terminatingBusy = terminateTarget !== null && rowBusy[terminateTarget.id] === 'terminate'
  const rotatingBusy = rotateTarget !== null && rowBusy[rotateTarget.id] === 'rotate'

  return (
    <>
      <Card flush aria-labelledby="cx-nb-title">
        <div className="cx-card__pad">
          <CardHeader
            id="cx-nb-title"
            title={<span className="cx-title-icon"><SquareTerminal size={17} aria-hidden="true" /> Notebook sessions</span>}
            description="Simulated notebook records, and GPU notebooks running JupyterLab."
            action={
              <div className="cx-card__actions">
                <AvailabilityBadge availability="simulated" note="Records without a GPU are simulated and provision nothing. GPU notebooks need a notebook-capable GPU provider." />
                <Button variant="primary" size="sm" onClick={openCreate} disabled={loadError?.kind === 'unauthenticated'}>
                  <Plus size={15} /> New notebook
                </Button>
              </div>
            }
          />
          {rowMessage ? <InlineStatus tone={rowMessage.tone}>{rowMessage.text}</InlineStatus> : null}
        </div>
        {loadError && list.length === 0 ? (
          <ErrorState error={loadError} onRetry={notebooks.refresh} onSignIn={() => void signOutToLogin()} what="your notebooks" compact />
        ) : notebooks.state.status === 'loading' && list.length === 0 ? (
          <div className="cx-card__pad"><LoadingBlock lines={3} label="Loading notebooks" /></div>
        ) : (
          <DataTable
            caption="Your notebook sessions"
            stackOnMobile
            columns={columns}
            rows={list}
            rowKey={(n) => n.id}
            empty={
              <EmptyState
                compact
                icon={<FlaskConical size={24} />}
                title="No notebook records yet"
                body="A notebook without a GPU is a simulated record: it does not start a GPU, a Jupyter server or an SSH server. Choose a GPU to launch a notebook with JupyterLab."
                actions={<Button variant="primary" size="sm" onClick={openCreate}><Plus size={15} /> New notebook</Button>}
              />
            }
          />
        )}
        <p className="cx-card__pad cx-footnote cx-footnote--flush">
          Connection details are intentionally not shown: a simulated notebook has no SSH server or Jupyter URL you could connect to.
          GPU notebooks open through <strong>Open</strong>, which signs you in to JupyterLab with a single-use link once it is ready.
        </p>
      </Card>

      <Dialog
        open={createOpen}
        title="New notebook"
        description={
          selectedOffering
            ? 'This launches a GPU instance running JupyterLab. The GPU is billed while it runs; stop or terminate it when you are done.'
            : 'This adds a simulated record to your account. No GPU, Jupyter server or SSH server is provisioned.'
        }
        onClose={() => setCreateOpen(false)}
        dismissible={!creating}
      >
        <form className="cx-form" onSubmit={submitCreate} noValidate>
          <Field label="Notebook name" hint={`Up to ${NOTEBOOK_NAME_MAX} characters.`}>
            {({ inputId, describedBy }) => (
              <TextInput
                id={inputId}
                value={name}
                onChange={(e) => {
                  setName(e.target.value)
                  resetKeyAfterEdit()
                }}
                maxLength={NOTEBOOK_NAME_MAX}
                autoComplete="off"
                aria-describedby={describedBy}
                data-autofocus
                placeholder="Fine-tuning scratchpad"
              />
            )}
          </Field>
          <Field
            label="SSH key (optional)"
            hint={selectedOffering ? 'Installed on the GPU instance for SSH access.' : 'Stored on the record. It has no effect while the runtime is simulated.'}
          >
            {({ inputId, describedBy }) => (
              <Select
                id={inputId}
                value={sshKeyId}
                onChange={(e) => {
                  setSshKeyId(e.target.value)
                  resetKeyAfterEdit()
                }}
                aria-describedby={describedBy}
              >
                <option value="">None</option>
                {sshKeys.map((k) => (
                  <option key={k.id} value={k.id}>{k.name}</option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="GPU" hint={gpuFieldHint} error={offeringsError}>
            {({ inputId, describedBy, invalid }) => (
              <Select
                id={inputId}
                value={selectedOfferingKey}
                onChange={(e) => {
                  setSelectedOfferingKey(e.target.value)
                  resetKeyAfterEdit()
                }}
                aria-describedby={describedBy}
                aria-invalid={invalid}
                aria-busy={offeringsLoading}
              >
                <option value="">No GPU (simulated record)</option>
                {offeringsLoading ? (
                  <option value="" disabled>Loading GPU offerings…</option>
                ) : null}
                {offerings.map((o) => (
                  <option key={offeringOptionValue(o)} value={offeringOptionValue(o)}>
                    {`${o.name} (${o.provider_id} · ${o.region}) · ${o.vram_gb} GB · ₹${o.hourly_price_inr}/h`}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          {offeringsError ? (
            <div className="cx-form__actions cx-form__actions--start">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setOfferingsReloadNonce((n) => n + 1)}
                disabled={offeringsLoading || creating}
              >
                {offeringsLoading ? 'Retrying…' : 'Retry GPU offerings'}
              </Button>
            </div>
          ) : null}
          {createError ? <p className="cx-form-error" role="alert">{createError}</p> : null}
          <div className="cx-dialog__foot cx-dialog__foot--inline">
            <Button variant="ghost" onClick={() => setCreateOpen(false)} disabled={creating}>Cancel</Button>
            <Button variant="primary" type="submit" disabled={creating}>
              {creating ? (selectedOffering ? 'Launching…' : 'Creating…') : selectedOffering ? 'Launch notebook' : 'Create record'}
            </Button>
          </div>
        </form>
      </Dialog>

      <ConfirmDialog
        open={rotateTarget !== null}
        title={`Rotate access token for “${rotateTarget?.name ?? ''}”?`}
        description="The previous token, any active JupyterLab proxy sessions, and any unused Open links stop working immediately."
        confirmLabel="Rotate token"
        busy={rotatingBusy}
        error={rotateError}
        danger={false}
        onConfirm={() => rotateTarget && void rotateToken(rotateTarget)}
        onCancel={() => { if (!rotatingBusy) { setRotateError(null); setRotateTarget(null) } }}
      />

      <Dialog
        open={revealedToken !== null}
        title="New notebook access token"
        description="Shown once. Copy this token now if you use direct token sign-in; Inferxe does not store or display it again. Your previous token and active sessions stopped working immediately."
        onClose={() => setRevealedToken(null)}
        footer={<Button variant="primary" onClick={() => setRevealedToken(null)}>Done</Button>}
      >
        {revealedToken ? (
          <div className="cx-stack">
            <div className="cx-secret">
              <code className="cx-secret__value" aria-label="New notebook access token">
                {revealedToken.accessToken}
              </code>
              <CopyButton text={revealedToken.accessToken} label="Copy token" />
            </div>
            <p className="cx-muted cx-small">
              <strong>{revealedToken.notebookName}</strong>
            </p>
          </div>
        ) : null}
      </Dialog>

      <ConfirmDialog
        open={terminateTarget !== null}
        title={`Terminate “${terminateTarget?.name ?? ''}”?`}
        description={
          terminateTarget?.gpuBacked
            ? 'The GPU instance is terminated and billing stops. Files stored only on the instance are lost.'
            : 'The simulated notebook is marked as terminated and removed from this list. No real infrastructure is affected.'
        }
        confirmLabel="Terminate"
        busy={terminatingBusy}
        error={terminateError}
        onConfirm={() => terminateTarget && void act('terminate', terminateTarget)}
        onCancel={() => { if (!terminatingBusy) setTerminateTarget(null) }}
      />
    </>
  )
}

/* ───────────────────────── Page ───────────────────────── */

export default function DeveloperPage() {
  const section = getSection('developer')
  usePageMeta(section.label, section.description)
  const { refresh: refreshWorkspace } = useCustomerWorkspace()
  const sshKeys = useAsyncResource(listSshKeys, { cacheKey: 'ssh-keys' })
  const notebooks = useAsyncResource(listNotebooks, { cacheKey: 'notebooks' })

  const refreshAll = () => {
    sshKeys.refresh()
    notebooks.refresh()
  }

  return (
    <>
      <PageHeader
        title="SSH keys & notebooks"
        description="Register SSH public keys and manage your notebooks."
        actions={
          <Button variant="secondary" onClick={refreshAll} aria-label="Refresh SSH keys and notebooks" data-tip="Refresh">
            <RefreshCw size={15} />
          </Button>
        }
      />

      <Notice tone="warning" icon={<FlaskConical size={17} />}>
        <strong>Notebooks without a GPU are simulated.</strong> Creating, starting or stopping one only changes a
        record in your account; no GPU, Jupyter server or SSH server is provisioned, so there is nothing to connect to.
        Choosing a GPU launches a real instance running JupyterLab when a notebook-capable GPU provider is enabled;
        notebooks on the mock provider stay simulated and never become ready. SSH keys below are real and stored in your account.
      </Notice>

      <div className="cx-stack">
        <SshKeysCard keys={sshKeys} onChanged={refreshWorkspace} />
        <NotebooksCard notebooks={notebooks} sshKeys={sshKeys.state.data ?? []} onChanged={refreshWorkspace} />
      </div>
    </>
  )
}
