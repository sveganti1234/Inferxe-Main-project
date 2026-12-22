import { useEffect, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { AlertCircle, X } from 'lucide-react'
import {
  ALLOWED_LLM_TAGS,
  APPROVED_LLM_PROVIDERS,
  type AdminLlmListing,
  type ApprovedLlmProvider,
  type CreateLlmListingInput,
  type UpdateLlmListingInput,
} from '../../lib/adminLlmListingsService'

interface LlmListingFormDialogProps {
  mode: 'create' | 'edit'
  initialListing?: AdminLlmListing | null
  existingIds: string[]
  tagsSupported: boolean
  saving: boolean
  submitError?: string | null
  onClose: () => void
  onCreate: (input: CreateLlmListingInput) => Promise<void>
  onUpdate: (input: UpdateLlmListingInput) => Promise<void>
}

function splitModelId(fullId: string): { provider: ApprovedLlmProvider; slug: string } {
  const idx = fullId.indexOf('/')
  const rawProvider = idx > 0 ? fullId.slice(0, idx).toLowerCase() : 'groq'
  const provider = (APPROVED_LLM_PROVIDERS as readonly string[]).includes(rawProvider)
    ? (rawProvider as ApprovedLlmProvider)
    : 'groq'
  const slug = idx > 0 ? fullId.slice(idx + 1) : fullId
  return { provider, slug }
}

function parseOptionalNumber(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const num = Number(trimmed)
  return Number.isFinite(num) ? num : Number.NaN
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export default function LlmListingFormDialog({
  mode,
  initialListing,
  existingIds,
  tagsSupported,
  saving,
  submitError,
  onClose,
  onCreate,
  onUpdate,
}: LlmListingFormDialogProps) {
  const parsedInitial = initialListing ? splitModelId(initialListing.id) : { provider: 'groq' as ApprovedLlmProvider, slug: '' }

  const [provider, setProvider] = useState<ApprovedLlmProvider>(parsedInitial.provider)
  const [modelSlug, setModelSlug] = useState(parsedInitial.slug)
  const [modelName, setModelName] = useState(initialListing?.model ?? '')
  const [inputPrice, setInputPrice] = useState(
    initialListing?.input_usd_per_1m !== null && initialListing?.input_usd_per_1m !== undefined
      ? String(initialListing.input_usd_per_1m)
      : '',
  )
  const [outputPrice, setOutputPrice] = useState(
    initialListing?.output_usd_per_1m !== null && initialListing?.output_usd_per_1m !== undefined
      ? String(initialListing.output_usd_per_1m)
      : '',
  )
  const [isFree, setIsFree] = useState(initialListing?.is_free === true)
  const [commissionPct, setCommissionPct] = useState(
    initialListing?.commission_pct !== null && initialListing?.commission_pct !== undefined
      ? String(initialListing.commission_pct)
      : '',
  )
  const [sourceUrl, setSourceUrl] = useState(initialListing?.source_url ?? '')
  const [enabled, setEnabled] = useState(initialListing ? initialListing.enabled !== false : true)
  const [selectedTags, setSelectedTags] = useState<string[]>(
    Array.isArray(initialListing?.tags) ? [...initialListing.tags] : [],
  )
  const [validationError, setValidationError] = useState<string | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose()
    }
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    window.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prevOverflow
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose, saving])

  const handleToggleFree = (checked: boolean) => {
    setIsFree(checked)
    if (checked) {
      setInputPrice('0')
      setOutputPrice('0')
    }
    setValidationError(null)
  }

  const handleToggleTag = (tag: string) => {
    setSelectedTags((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag],
    )
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (saving) return
    setValidationError(null)

    const cleanSlug = modelSlug.trim()
    const canonicalId = mode === 'edit' && initialListing
      ? initialListing.id
      : `${provider}/${cleanSlug}`

    if (mode === 'create') {
      if (!(APPROVED_LLM_PROVIDERS as readonly string[]).includes(provider)) {
        setValidationError(`Unsupported provider. Approved providers: ${APPROVED_LLM_PROVIDERS.join(', ')}.`)
        return
      }
      if (!cleanSlug || /\s/.test(cleanSlug) || cleanSlug.startsWith('/') || cleanSlug.endsWith('/') || cleanSlug.includes('//') || cleanSlug.includes('..')) {
        setValidationError('Enter a valid model ID (e.g. openai/gpt-oss-20b) with no spaces or invalid slashes.')
        return
      }
      if (existingIds.some((id) => id.toLowerCase() === canonicalId.toLowerCase())) {
        setValidationError(`Model "${canonicalId}" already exists in the catalogue.`)
        return
      }
    }

    const cleanModelName = modelName.trim()
    if (cleanModelName.length > 160) {
      setValidationError('Model name must be at most 160 characters.')
      return
    }

    const inNum = parseOptionalNumber(inputPrice)
    const outNum = parseOptionalNumber(outputPrice)
    if (inNum === null || Number.isNaN(inNum) || inNum < 0) {
      setValidationError('Input price per 1M tokens (USD) must be a valid non-negative number.')
      return
    }
    if (outNum === null || Number.isNaN(outNum) || outNum < 0) {
      setValidationError('Output price per 1M tokens (USD) must be a valid non-negative number.')
      return
    }

    if (isFree && (inNum !== 0 || outNum !== 0)) {
      setValidationError('Free models must have both input and output prices set to 0.')
      return
    }
    if (!isFree && inNum === 0 && outNum === 0) {
      setValidationError('Zero-priced models (0 / 0) must be marked as Free.')
      return
    }

    const commNum = parseOptionalNumber(commissionPct)
    if (Number.isNaN(commNum) || (commNum !== null && (commNum < 0 || commNum > 100))) {
      setValidationError('Commission percentage must be between 0 and 100, or left blank.')
      return
    }

    const cleanSourceUrl = sourceUrl.trim()
    if (cleanSourceUrl && !isValidHttpUrl(cleanSourceUrl)) {
      setValidationError('Source URL must be a valid http:// or https:// URL.')
      return
    }

    if (mode === 'create') {
      const payload: CreateLlmListingInput = {
        id: canonicalId,
        model: cleanModelName || null,
        input_usd_per_1m: inNum,
        output_usd_per_1m: outNum,
        is_free: isFree,
        commission_pct: commNum,
        source_url: cleanSourceUrl || null,
        enabled,
      }
      if (tagsSupported) {
        payload.tags = selectedTags
      }
      await onCreate(payload)
      return
    }

    if (!initialListing) return
    const patch: UpdateLlmListingInput = { id: initialListing.id }
    const nextModel = cleanModelName || null
    if (nextModel !== (initialListing.model ?? null)) patch.model = nextModel
    if (inNum !== initialListing.input_usd_per_1m) patch.input_usd_per_1m = inNum
    if (outNum !== initialListing.output_usd_per_1m) patch.output_usd_per_1m = outNum
    if (isFree !== (initialListing.is_free === true)) patch.is_free = isFree
    const nextComm = commNum
    if (nextComm !== (initialListing.commission_pct ?? null)) patch.commission_pct = nextComm
    const nextUrl = cleanSourceUrl || null
    if (nextUrl !== (initialListing.source_url ?? null)) patch.source_url = nextUrl
    if (enabled !== (initialListing.enabled !== false)) patch.enabled = enabled
    if (tagsSupported) {
      const origTags = [...(initialListing.tags ?? [])].sort().join(',')
      const nextTags = [...selectedTags].sort().join(',')
      if (nextTags !== origTags) patch.tags = selectedTags
    }

    if (Object.keys(patch).length === 1) {
      setValidationError('No changes to save.')
      return
    }
    await onUpdate(patch)
  }

  const activeError = validationError || submitError || null

  const modalContent = (
    <div
      className="mw-modal-backdrop mw-provider-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={mode === 'create' ? 'Add LLM Listing' : 'Edit LLM Listing'}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1200,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose()
      }}
    >
      <div
        className="mw-modal mw-provider-modal"
        style={{
          width: 'min(640px, 100%)',
          maxWidth: 640,
          maxHeight: 'calc(100vh - 32px)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <div className="mw-modal-head" style={{ flexShrink: 0 }}>
          <div>
            <h3>{mode === 'create' ? 'Add LLM Listing' : 'Edit LLM Listing'}</h3>
            <p className="mw-muted" style={{ margin: '4px 0 0', fontSize: '0.82rem' }}>
              {mode === 'create'
                ? 'Register a new model offer in llm_model_endpoints (USD per 1M tokens).'
                : initialListing?.id}
            </p>
          </div>
          <button
            type="button"
            className="mw-icon-btn"
            aria-label="Close LLM listing form"
            disabled={saving}
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>

        <form
          noValidate
          onSubmit={(e) => void handleSubmit(e)}
          style={{
            display: 'flex',
            flexDirection: 'column',
            flex: 1,
            minHeight: 0,
            overflow: 'hidden',
          }}
        >
          <div
            className="mw-modal-body"
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 14,
              flex: 1,
              minHeight: 0,
              overflowY: 'auto',
            }}
          >
            {activeError && (
              <div className="dash-pwd-alert dash-pwd-alert--error" role="alert">
                <AlertCircle size={16} />
                <span>{activeError}</span>
              </div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 12 }}>
              <label className="mw-field">
                <span>Provider</span>
                <select
                  aria-label="Provider"
                  value={provider}
                  disabled={mode === 'edit' || saving}
                  onChange={(e) => {
                    setProvider(e.target.value as ApprovedLlmProvider)
                    setValidationError(null)
                  }}
                >
                  {APPROVED_LLM_PROVIDERS.map((p) => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
              </label>

              <label className="mw-field">
                <span>Model ID</span>
                <input
                  type="text"
                  aria-label="Model ID"
                  placeholder="e.g. openai/gpt-oss-20b"
                  value={modelSlug}
                  disabled={mode === 'edit' || saving}
                  onChange={(e) => {
                    setModelSlug(e.target.value)
                    setValidationError(null)
                  }}
                />
              </label>
            </div>

            {mode === 'create' && modelSlug.trim() && (
              <small className="mw-muted">
                Full catalogue ID: <code className="dash-mono">{provider}/{modelSlug.trim()}</code>
              </small>
            )}

            <label className="mw-field">
              <span>Model Name (optional alias)</span>
              <input
                type="text"
                aria-label="Model Name"
                placeholder="e.g. openai/gpt-oss-20b"
                value={modelName}
                disabled={saving}
                onChange={(e) => setModelName(e.target.value)}
              />
            </label>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: '0.88rem', cursor: 'pointer' }}>
              <input
                type="checkbox"
                aria-label="Is Free"
                checked={isFree}
                disabled={saving}
                onChange={(e) => handleToggleFree(e.target.checked)}
              />
              <span>Free tier model (Is Free — forces $0.00 input &amp; output pricing)</span>
            </label>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 12 }}>
              <label className="mw-field">
                <span>Input USD / 1M</span>
                <input
                  type="number"
                  step="any"
                  min="0"
                  aria-label="Input USD per 1M tokens"
                  placeholder="0.00"
                  value={inputPrice}
                  disabled={saving || isFree}
                  onChange={(e) => {
                    setInputPrice(e.target.value)
                    setValidationError(null)
                  }}
                />
              </label>

              <label className="mw-field">
                <span>Output USD / 1M</span>
                <input
                  type="number"
                  step="any"
                  min="0"
                  aria-label="Output USD per 1M tokens"
                  placeholder="0.00"
                  value={outputPrice}
                  disabled={saving || isFree}
                  onChange={(e) => {
                    setOutputPrice(e.target.value)
                    setValidationError(null)
                  }}
                />
              </label>

              <label className="mw-field">
                <span>Commission % (optional)</span>
                <input
                  type="number"
                  step="any"
                  min="0"
                  max="100"
                  aria-label="Commission percentage"
                  placeholder="Not set"
                  value={commissionPct}
                  disabled={saving}
                  onChange={(e) => {
                    setCommissionPct(e.target.value)
                    setValidationError(null)
                  }}
                />
              </label>
            </div>

            <label className="mw-field">
              <span>Source URL (optional)</span>
              <input
                type="url"
                aria-label="Source URL"
                placeholder="https://provider.example/pricing"
                value={sourceUrl}
                disabled={saving}
                onChange={(e) => {
                  setSourceUrl(e.target.value)
                  setValidationError(null)
                }}
              />
            </label>

            {tagsSupported && (
              <div className="mw-field">
                <span>Tags (optional)</span>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 6 }}>
                  {ALLOWED_LLM_TAGS.map((tag) => {
                    const active = selectedTags.includes(tag)
                    return (
                      <button
                        key={tag}
                        type="button"
                        aria-pressed={active}
                        className={active ? 'mw-status mw-status--available' : 'mw-status mw-status--stopped'}
                        style={{ cursor: 'pointer', border: '1px solid var(--border)' }}
                        disabled={saving}
                        onClick={() => handleToggleTag(tag)}
                      >
                        {tag}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: '0.88rem', cursor: 'pointer' }}>
              <input
                type="checkbox"
                aria-label="Enabled"
                checked={enabled}
                disabled={saving}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              <span>Enabled in catalogue</span>
            </label>
          </div>

          <div className="mw-modal-foot" style={{ flexShrink: 0 }}>
            <button
              type="button"
              className="mw-secondary"
              disabled={saving}
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="dash-btn-primary mw-primary"
              disabled={saving}
            >
              {saving
                ? 'Saving...'
                : mode === 'create'
                  ? 'Create Listing'
                  : 'Save Changes'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent
}
