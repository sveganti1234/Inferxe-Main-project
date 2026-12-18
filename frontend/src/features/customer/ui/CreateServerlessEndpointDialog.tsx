/**
 * Create / Edit Serverless Endpoint dialog — mirrors Dedicated GPU's familiar deployment flow
 * while enforcing strict Serverless GPU provider capability verification.
 * Never fakes deployments or reuses Dedicated GPU provisioning when backend support is absent.
 */
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { AlertTriangle, Check, Cpu, Layers, Plus, SlidersHorizontal, Trash2 } from 'lucide-react'
import { CustomerApiError } from '../data/http'
import {
  SCALING_METRIC_OPTIONS,
  createEnvVarRow,
  createServerlessEndpoint,
  createInitialEndpointDraft,
  draftFromExistingEndpoint,
  formatServerlessRate,
  generateIdempotencyKey,
  providerSupportsCapability,
  updateServerlessEndpoint,
  validateEndpointDraft,
  type CreateEndpointDraft,
  type CreateEndpointValidationErrors,
  type ScalingMetric,
  type ServerlessCapabilitiesSummary,
  type ServerlessEndpoint,
  type ServerlessProfile,
} from '../data/serverless'
import { Field, InlineStatus, Select, TextArea, TextInput } from './controls'
import { Dialog } from './Dialog'
import { Button, Notice, StatusPill } from './primitives'

function parseBoundedInt(raw: string, fallback: number): number {
  if (raw.trim() === '') return fallback
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : Number.NaN
}

export function CreateServerlessEndpointDialog({
  open,
  initialProfile = null,
  editingEndpoint = null,
  capabilities,
  capabilitiesLoading = false,
  onClose,
  onSuccess,
}: {
  open: boolean
  initialProfile?: ServerlessProfile | null
  editingEndpoint?: ServerlessEndpoint | null
  capabilities: ServerlessCapabilitiesSummary
  capabilitiesLoading?: boolean
  onClose: () => void
  onSuccess?: (endpoint: ServerlessEndpoint, mode: 'create' | 'edit') => void
}) {
  const isEdit = Boolean(editingEndpoint)
  const [draft, setDraft] = useState<CreateEndpointDraft>(() =>
    editingEndpoint ? draftFromExistingEndpoint(editingEndpoint) : createInitialEndpointDraft(initialProfile),
  )
  const [errors, setErrors] = useState<CreateEndpointValidationErrors>({})
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [idempotencyKey, setIdempotencyKey] = useState(() => generateIdempotencyKey('ep'))

  const verifiedProviders = capabilities.supported_providers
  const verifiedProfiles = capabilities.profiles

  useEffect(() => {
    if (!open) return
    const nextDraft = editingEndpoint
      ? draftFromExistingEndpoint(editingEndpoint)
      : createInitialEndpointDraft(initialProfile)
    if (!editingEndpoint && !nextDraft.providerId && verifiedProviders.length > 0) {
      nextDraft.providerId = verifiedProviders[0].provider_id
    }
    if (!editingEndpoint && !nextDraft.gpuProfileId && verifiedProfiles.length > 0) {
      const match = verifiedProfiles.find((p) => !nextDraft.providerId || p.provider_id === nextDraft.providerId)
      if (match) {
        nextDraft.gpuProfileId = match.profile_id
        nextDraft.region = match.region
      }
    }
    setDraft(nextDraft)
    setErrors({})
    setSubmitError(null)
    setSubmitting(false)
    setIdempotencyKey(generateIdempotencyKey('ep'))
  }, [open, initialProfile, editingEndpoint, verifiedProviders, verifiedProfiles])

  const selectedProvider = useMemo(
    () => capabilities.providers.find((p) => p.provider_id === draft.providerId),
    [capabilities.providers, draft.providerId],
  )

  const providerProfiles = useMemo(() => {
    if (!draft.providerId) return verifiedProfiles
    return verifiedProfiles.filter((p) => p.provider_id === draft.providerId)
  }, [verifiedProfiles, draft.providerId])

  const providerRegions = useMemo(() => {
    const fromProfiles = [...new Set(providerProfiles.map((p) => p.region).filter(Boolean))]
    const fromProvider = selectedProvider?.regions ?? []
    return [...new Set([...fromProfiles, ...fromProvider])]
  }, [providerProfiles, selectedProvider])

  const selectedProfile = useMemo(
    () => verifiedProfiles.find((p) => p.profile_id === draft.gpuProfileId) ?? null,
    [verifiedProfiles, draft.gpuProfileId],
  )

  const scalingMetricOptions = useMemo(() => {
    const declared = selectedProvider?.supported_scaling_metrics
    if (!declared || declared.length === 0) return SCALING_METRIC_OPTIONS
    const filtered = SCALING_METRIC_OPTIONS.filter((opt) => declared.includes(opt.value))
    return filtered.length > 0 ? filtered : SCALING_METRIC_OPTIONS
  }, [selectedProvider])

  const scalingMeta =
    scalingMetricOptions.find((option) => option.value === draft.scalingMetric) ?? scalingMetricOptions[0]

  const requiredCapability = isEdit ? 'serverless_update_endpoint' : 'serverless_create_endpoint'
  const canSubmitProvider = providerSupportsCapability(selectedProvider, requiredCapability)

  const updateField = <K extends keyof CreateEndpointDraft>(key: K, value: CreateEndpointDraft[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }))
    setErrors((prev) => {
      if (!prev[key]) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
    setSubmitError(null)
  }

  const handleProviderChange = (providerId: string) => {
    const firstProfile = verifiedProfiles.find((p) => p.provider_id === providerId)
    const nextProvider = capabilities.providers.find((p) => p.provider_id === providerId)
    const allowedMetrics = nextProvider?.supported_scaling_metrics ?? []
    setDraft((prev) => {
      const keepMetric = allowedMetrics.length === 0 || allowedMetrics.includes(prev.scalingMetric)
      const fallbackOption = SCALING_METRIC_OPTIONS.find((opt) => allowedMetrics.includes(opt.value)) ?? SCALING_METRIC_OPTIONS[0]
      return {
        ...prev,
        providerId,
        gpuProfileId: firstProfile?.profile_id ?? '',
        region: firstProfile?.region ?? '',
        scalingMetric: keepMetric ? prev.scalingMetric : fallbackOption.value,
        scalingTarget: keepMetric ? prev.scalingTarget : fallbackOption.defaultTarget,
      }
    })
    setErrors((prev) => {
      const next = { ...prev }
      delete next.providerId
      delete next.region
      delete next.gpuProfileId
      return next
    })
    setSubmitError(null)
  }

  const handleProfileChange = (profileId: string) => {
    const profile = verifiedProfiles.find((p) => p.profile_id === profileId)
    setDraft((prev) => ({
      ...prev,
      gpuProfileId: profileId,
      region: profile?.region ?? prev.region,
    }))
    setErrors((prev) => {
      const next = { ...prev }
      delete next.gpuProfileId
      delete next.region
      return next
    })
    setSubmitError(null)
  }

  const handleScalingMetricChange = (metric: ScalingMetric) => {
    const meta = SCALING_METRIC_OPTIONS.find((item) => item.value === metric)
    setDraft((prev) => ({
      ...prev,
      scalingMetric: metric,
      scalingTarget: meta?.defaultTarget ?? prev.scalingTarget,
    }))
    setSubmitError(null)
  }

  const addEnvRow = () => {
    setDraft((prev) => ({ ...prev, envVars: [...prev.envVars, createEnvVarRow()] }))
    setErrors((prev) => {
      const next = { ...prev }
      delete next.envVars
      return next
    })
  }

  const updateEnvRow = (id: string, field: 'key' | 'value', val: string) => {
    setDraft((prev) => ({
      ...prev,
      envVars: prev.envVars.map((row) => (row.id === id ? { ...row, [field]: val } : row)),
    }))
    setErrors((prev) => {
      const next = { ...prev }
      delete next.envVars
      return next
    })
    setSubmitError(null)
  }

  const removeEnvRow = (id: string) => {
    setDraft((prev) => ({ ...prev, envVars: prev.envVars.filter((row) => row.id !== id) }))
    setErrors((prev) => {
      const next = { ...prev }
      delete next.envVars
      return next
    })
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (submitting) return
    const nextErrors = validateEndpointDraft(draft, { isEdit })
    setErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) {
      setSubmitError(null)
      return
    }

    if (!canSubmitProvider) {
      setSubmitError(
        verifiedProviders.length === 0
          ? 'No configured backend provider supports serverless endpoint deployment yet.'
          : `Provider "${selectedProvider?.display_name ?? draft.providerId}" does not advertise "${requiredCapability}".`,
      )
      return
    }

    setSubmitting(true)
    setSubmitError(null)
    try {
      const saved = isEdit && editingEndpoint
        ? await updateServerlessEndpoint(editingEndpoint.id, editingEndpoint.provider_id, draft)
        : await createServerlessEndpoint(draft, idempotencyKey)
      onSuccess?.(saved, isEdit ? 'edit' : 'create')
      onClose()
    } catch (err) {
      setSubmitError(err instanceof CustomerApiError ? err.message : 'Endpoint deployment failed.')
    } finally {
      setSubmitting(false)
    }
  }

  const configuredEnvCount = draft.envVars.filter((row) => row.key.trim()).length

  return (
    <Dialog
      open={open}
      onClose={onClose}
      dismissible={!submitting}
      size="wide"
      title={isEdit ? `Edit Endpoint: ${editingEndpoint?.name}` : 'Create Serverless Endpoint'}
      description="Configure provider, verified GPU profile, container image, environment variables, worker scaling, and execution timeout."
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="cx-create-serverless-form" disabled={submitting}>
            {submitting
              ? isEdit
                ? 'Saving…'
                : 'Deploying Endpoint…'
              : isEdit
                ? 'Save Configuration'
                : 'Deploy Endpoint'}
          </Button>
        </>
      }
    >
      <form id="cx-create-serverless-form" className="cx-stack" onSubmit={handleSubmit} noValidate>
        {!capabilitiesLoading && verifiedProviders.length === 0 ? (
          <Notice tone="warning" icon={<AlertTriangle size={17} />}>
            <strong>Serverless provider integration required:</strong> None of the registered backend GPU providers
            currently support serverless endpoint creation. You can fill out and validate your configuration below, but
            live endpoint deployment will remain blocked until a serverless-capable provider adapter is enabled.
          </Notice>
        ) : null}

        {/* 1. Endpoint Identity, Provider, Region & GPU Profile */}
        <section className="cx-serverless-form-section" aria-label="Endpoint identity and hardware">
          <div className="cx-serverless-form-section__head">
            <Cpu size={15} aria-hidden="true" />
            <h3>1. Endpoint, Provider &amp; GPU Profile</h3>
          </div>

          <div className="cx-grid cx-grid--2">
            <Field label="Endpoint Name" hint="Lowercase slug, e.g. llama-8b-worker" error={errors.name}>
              {({ inputId, describedBy, invalid }) => (
                <TextInput
                  id={inputId}
                  data-autofocus
                  value={draft.name}
                  disabled={isEdit || submitting}
                  onChange={(e) => updateField('name', e.target.value)}
                  placeholder="llama-8b-worker"
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                />
              )}
            </Field>

            <Field
              label="Provider"
              hint={
                capabilitiesLoading
                  ? 'Checking serverless-capable providers…'
                  : verifiedProviders.length === 0
                    ? 'No enabled provider advertises serverless deployment yet.'
                    : 'Only providers declaring serverless capabilities are selectable.'
              }
              error={errors.providerId}
            >
              {({ inputId, describedBy, invalid }) => (
                <Select
                  id={inputId}
                  value={draft.providerId}
                  disabled={isEdit || submitting}
                  onChange={(e) => handleProviderChange(e.target.value)}
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                >
                  <option value="">
                    {verifiedProviders.length === 0
                      ? 'No serverless-capable provider connected'
                      : 'Select a provider…'}
                  </option>
                  {capabilities.providers.map((provider) => (
                    <option
                      key={provider.provider_id}
                      value={provider.provider_id}
                      disabled={!provider.supports_serverless || !provider.enabled || !provider.configured}
                    >
                      {provider.display_name} (
                      {provider.supports_serverless ? provider.status : 'serverless not supported'})
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          </div>

          <div className="cx-grid cx-grid--2">
            <Field label="Region" error={errors.region}>
              {({ inputId, describedBy, invalid }) => (
                <Select
                  id={inputId}
                  value={draft.region}
                  disabled={isEdit || submitting || providerRegions.length === 0}
                  onChange={(e) => updateField('region', e.target.value)}
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                >
                  <option value="">
                    {providerRegions.length === 0 ? 'No verified serverless regions' : 'Select region…'}
                  </option>
                  {providerRegions.map((region) => (
                    <option key={region} value={region}>
                      {region}
                    </option>
                  ))}
                </Select>
              )}
            </Field>

            <Field label="Serverless GPU Profile" error={errors.gpuProfileId}>
              {({ inputId, describedBy, invalid }) => (
                <Select
                  id={inputId}
                  value={draft.gpuProfileId}
                  disabled={isEdit || submitting || providerProfiles.length === 0}
                  onChange={(e) => handleProfileChange(e.target.value)}
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                >
                  <option value="">
                    {providerProfiles.length === 0 ? 'No verified serverless GPU profiles' : 'Select GPU profile…'}
                  </option>
                  {providerProfiles.map((profile) => (
                    <option key={profile.profile_id} value={profile.profile_id}>
                      {profile.gpu_model} · {profile.vram_gb} GB ·{' '}
                      {formatServerlessRate(profile.price_per_second, profile.price_per_hour_equiv, profile.currency)}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          </div>
        </section>

        {/* 2. Docker Image & Model / Workload Configuration */}
        <section className="cx-serverless-form-section" aria-label="Container and workload configuration">
          <div className="cx-serverless-form-section__head">
            <Layers size={15} aria-hidden="true" />
            <h3>2. Docker Image &amp; Workload Configuration</h3>
          </div>

          <Field
            label="Docker Image / Container Configuration"
            hint="Immutable image reference served by serverless workers."
            error={errors.containerImage}
          >
            {({ inputId, describedBy, invalid }) => (
              <TextInput
                id={inputId}
                value={draft.containerImage}
                disabled={submitting}
                onChange={(e) => updateField('containerImage', e.target.value)}
                placeholder="registry.example.com/team/serverless-worker:v1"
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
              />
            )}
          </Field>

          <Field
            label="Model or Workload Configuration"
            hint="Optional model ID, startup command, or runtime JSON payload."
            error={errors.workloadConfig}
          >
            {({ inputId, describedBy, invalid }) => (
              <TextArea
                id={inputId}
                rows={3}
                value={draft.workloadConfig}
                disabled={submitting}
                onChange={(e) => updateField('workloadConfig', e.target.value)}
                placeholder='{"model": "meta-llama/Llama-3.1-8B-Instruct", "max_batch_size": 8}'
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                style={{ fontFamily: 'var(--cx-font-mono)' }}
              />
            )}
          </Field>
        </section>

        {/* 3. Environment Variables */}
        <section className="cx-serverless-form-section" aria-label="Environment variables">
          <div className="cx-serverless-form-section__head cx-serverless-form-section__head--between">
            <h3>3. Environment Variables</h3>
            <Button type="button" variant="secondary" size="sm" onClick={addEnvRow} disabled={submitting}>
              <Plus size={14} aria-hidden="true" /> Add Variable
            </Button>
          </div>

          {draft.envVars.length === 0 ? (
            <p className="cx-hint">No environment variables configured. Click Add Variable to define runtime keys.</p>
          ) : (
            <div className="cx-serverless-env-list">
              {draft.envVars.map((row, idx) => (
                <div key={row.id} className="cx-serverless-env-row">
                  <TextInput
                    aria-label={`Environment variable ${idx + 1} key`}
                    placeholder="VARIABLE_NAME"
                    value={row.key}
                    disabled={submitting}
                    onChange={(e) => updateEnvRow(row.id, 'key', e.target.value)}
                    style={{ fontFamily: 'var(--cx-font-mono)' }}
                  />
                  <TextInput
                    aria-label={`Environment variable ${idx + 1} value`}
                    type="password"
                    placeholder="Value (masked)"
                    value={row.value}
                    disabled={submitting}
                    onChange={(e) => updateEnvRow(row.id, 'value', e.target.value)}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => removeEnvRow(row.id)}
                    aria-label={`Remove variable ${idx + 1}`}
                  >
                    <Trash2 size={14} />
                  </Button>
                </div>
              ))}
            </div>
          )}
          {isEdit && draft.envVars.length > 0 ? (
            <p className="cx-hint">
              Leave an existing variable value blank to preserve its currently saved secret on the provider.
            </p>
          ) : null}
          {errors.envVars ? (
            <p className="cx-field__error" role="alert">
              {errors.envVars}
            </p>
          ) : null}
        </section>

        {/* 4. Workers, Autoscaling & Execution Timeout */}
        <section className="cx-serverless-form-section" aria-label="Scaling and timeout configuration">
          <div className="cx-serverless-form-section__head">
            <SlidersHorizontal size={15} aria-hidden="true" />
            <h3>4. Workers, Autoscaling &amp; Execution Timeout</h3>
          </div>

          <div className="cx-grid cx-grid--3">
            <Field label="Minimum Workers" hint="0 enables scale-to-zero" error={errors.minWorkers}>
              {({ inputId, describedBy, invalid }) => (
                <TextInput
                  id={inputId}
                  type="number"
                  min={0}
                  max={32}
                  step={1}
                  value={Number.isNaN(draft.minWorkers) ? '' : String(draft.minWorkers)}
                  onChange={(e) => updateField('minWorkers', parseBoundedInt(e.target.value, 0))}
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                />
              )}
            </Field>

            <Field label="Maximum Workers" hint="Burst ceiling (1–64)" error={errors.maxWorkers}>
              {({ inputId, describedBy, invalid }) => (
                <TextInput
                  id={inputId}
                  type="number"
                  min={1}
                  max={64}
                  step={1}
                  value={Number.isNaN(draft.maxWorkers) ? '' : String(draft.maxWorkers)}
                  onChange={(e) => updateField('maxWorkers', parseBoundedInt(e.target.value, 1))}
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                />
              )}
            </Field>

            <Field label="Execution Timeout (s)" hint="Per-job ceiling (10–86400s)" error={errors.executionTimeoutSeconds}>
              {({ inputId, describedBy, invalid }) => (
                <TextInput
                  id={inputId}
                  type="number"
                  min={10}
                  max={86400}
                  step={10}
                  value={Number.isNaN(draft.executionTimeoutSeconds) ? '' : String(draft.executionTimeoutSeconds)}
                  onChange={(e) => updateField('executionTimeoutSeconds', parseBoundedInt(e.target.value, 300))}
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                />
              )}
            </Field>
          </div>

          <div className="cx-grid cx-grid--3">
            <Field label="Autoscaling Metric">
              {({ inputId }) => (
                <Select
                  id={inputId}
                  value={draft.scalingMetric}
                  onChange={(e) => handleScalingMetricChange(e.target.value as ScalingMetric)}
                >
                  {scalingMetricOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </Select>
              )}
            </Field>

            <Field label={scalingMeta.targetLabel} hint={scalingMeta.targetHint} error={errors.scalingTarget}>
              {({ inputId, describedBy, invalid }) => (
                <TextInput
                  id={inputId}
                  type="number"
                  min={1}
                  max={draft.scalingMetric === 'gpu-utilization' ? 100 : 1000}
                  step={1}
                  value={Number.isNaN(draft.scalingTarget) ? '' : String(draft.scalingTarget)}
                  onChange={(e) => updateField('scalingTarget', parseBoundedInt(e.target.value, scalingMeta.defaultTarget))}
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                />
              )}
            </Field>

            <Field label="Idle Scale-Down Delay (s)" hint="Cooldown before scale-down (10–3600s)" error={errors.idleTimeoutSeconds}>
              {({ inputId, describedBy, invalid }) => (
                <TextInput
                  id={inputId}
                  type="number"
                  min={10}
                  max={3600}
                  step={5}
                  value={Number.isNaN(draft.idleTimeoutSeconds) ? '' : String(draft.idleTimeoutSeconds)}
                  onChange={(e) => updateField('idleTimeoutSeconds', parseBoundedInt(e.target.value, 60))}
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                />
              )}
            </Field>
          </div>
        </section>

        {/* 5. Configuration Review Summary (matches Dedicated GPU cx-deploy-calc-summary UX) */}
        <div className="cx-deploy-calc-summary" aria-label="Deployment configuration summary">
          <div className="cx-deploy-calc-row">
            <span className="cx-muted">Endpoint Name:</span>
            <span className="cx-mono">{draft.name.trim() || '—'}</span>
          </div>
          <div className="cx-deploy-calc-row">
            <span className="cx-muted">Provider · Region:</span>
            <span className="cx-mono">
              {selectedProvider?.display_name ?? (draft.providerId || '—')} · {draft.region || '—'}
            </span>
          </div>
          <div className="cx-deploy-calc-row">
            <span className="cx-muted">GPU Profile:</span>
            <span className="cx-mono">
              {selectedProfile ? `${selectedProfile.gpu_model} (${selectedProfile.vram_gb} GB VRAM)` : draft.gpuProfileId || '—'}
            </span>
          </div>
          <div className="cx-deploy-calc-row">
            <span className="cx-muted">Serverless Rate:</span>
            <span className="cx-mono cx-deploy-rate-bold">
              {selectedProfile
                ? formatServerlessRate(
                    selectedProfile.price_per_second,
                    selectedProfile.price_per_hour_equiv,
                    selectedProfile.currency,
                  )
                : 'Not configured'}
            </span>
          </div>
          <div className="cx-deploy-calc-row">
            <span className="cx-muted">Worker Scaling:</span>
            <span className="cx-mono">
              {draft.minWorkers}–{draft.maxWorkers} workers ({draft.scalingMetric}: {draft.scalingTarget}, idle {draft.idleTimeoutSeconds}s)
            </span>
          </div>
          <div className="cx-deploy-calc-row">
            <span className="cx-muted">Environment Keys / Timeout:</span>
            <span className="cx-mono">
              {configuredEnvCount} var{configuredEnvCount === 1 ? '' : 's'} · {draft.executionTimeoutSeconds}s timeout
            </span>
          </div>
          <div className="cx-deploy-calc-row">
            <span className="cx-muted">Backend Support:</span>
            {canSubmitProvider ? (
              <StatusPill tone="success" dot>
                <Check size={12} aria-hidden="true" /> Provider Ready
              </StatusPill>
            ) : (
              <StatusPill tone="warning">Integration Unavailable</StatusPill>
            )}
          </div>
        </div>

        {submitError ? <InlineStatus tone="error">{submitError}</InlineStatus> : null}
      </form>
    </Dialog>
  )
}
