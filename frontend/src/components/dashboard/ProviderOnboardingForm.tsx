import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { AlertCircle, ArrowLeft, Check, Loader2, Plus, RotateCcw, Send, ShieldCheck, X } from 'lucide-react'
import {
  GPU_MANUFACTURERS,
  GPU_MODEL_OPTIONS,
  INTEGRATION_MECHANISMS,
  createProvider,
  extractProviderGpuInfrastructure,
  formatOnboardingStatusLabel,
  formatOperationalStatusLabel,
  getProvider,
  submitProvider,
  updateProvider,
  type OnboardingStatus,
  type ProviderProfile,
} from '../../lib/providerOnboardingService'

export const ACTIVE_PROVIDER_DRAFT_ID_KEY = 'inferxe_provider_active_draft_id'
export const PROVIDER_DRAFT_BACKUP_KEY = 'inferxe_provider_draft_backup_v1'
const DEFAULT_AUTOSAVE_DELAY_MS = 1500
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

type AutoSaveStatus = 'idle' | 'dirty' | 'saving' | 'saved' | 'error'
type FieldErrorKey =
  | 'companyName'
  | 'contactName'
  | 'businessEmail'
  | 'regionsText'
  | 'integrationMechanism'
  | 'customGpuManufacturer'
  | 'customGpuModels'

interface DraftValues {
  companyName: string
  contactName: string
  businessEmail: string
  regionsText: string
  integrationMechanism: string
  gpuManufacturer: string
  customGpuManufacturer: string
  gpuModels: string[]
  customGpuModels: string[]
}

interface DraftBackupRecord extends DraftValues {
  providerId: string | null
  dirty: boolean
  updatedAt: number
}

interface ProviderOnboardingFormProps {
  providerId?: string | null
  isSuperAdmin: boolean
  flash: (title: string, detail?: string) => void
  onProviderChanged?: (provider: ProviderProfile) => void
  onSaved?: (provider: ProviderProfile) => void
  onClose?: (latest?: ProviderProfile | null) => void
  onDirtyChange?: (hasUnsavedOrBusy: boolean) => void
  onRegisterBackHandler?: (handler: (() => void) | null) => void
  embeddedMode?: boolean
  autoSaveDelayMs?: number
}

function OnboardingBadge({ status }: { status: OnboardingStatus }) {
  const norm = status.replace(/_/g, '-')
  return <span className={`mw-status mw-status--${norm}`}>{formatOnboardingStatusLabel(status)}</span>
}

function OperationalBadge({ status }: { status: ProviderProfile['status'] }) {
  const norm = status.replace(/_/g, '-')
  return <span className={`mw-status mw-status--${norm}`}>{formatOperationalStatusLabel(status)}</span>
}

function parseRegionsText(text: string): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const part of text.split(',')) {
    const clean = part.trim()
    if (!clean) continue
    const key = clean.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      result.push(clean)
    }
  }
  return result
}

function formatDateTime(iso: string | null): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })
}

function readActiveDraftId(): string | null {
  try {
    const raw = localStorage.getItem(ACTIVE_PROVIDER_DRAFT_ID_KEY)?.trim()
    return raw || null
  } catch {
    return null
  }
}

function writeActiveDraftId(id: string | null) {
  try {
    if (id) localStorage.setItem(ACTIVE_PROVIDER_DRAFT_ID_KEY, id)
    else localStorage.removeItem(ACTIVE_PROVIDER_DRAFT_ID_KEY)
  } catch {
    /* ignore storage quota errors */
  }
}

function readDraftBackup(): DraftBackupRecord | null {
  try {
    const raw = localStorage.getItem(PROVIDER_DRAFT_BACKUP_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<DraftBackupRecord>
    if (!parsed || typeof parsed !== 'object') return null
    return {
      providerId: typeof parsed.providerId === 'string' && parsed.providerId ? parsed.providerId : null,
      companyName: typeof parsed.companyName === 'string' ? parsed.companyName : '',
      contactName: typeof parsed.contactName === 'string' ? parsed.contactName : '',
      businessEmail: typeof parsed.businessEmail === 'string' ? parsed.businessEmail : '',
      regionsText: typeof parsed.regionsText === 'string' ? parsed.regionsText : '',
      integrationMechanism: typeof parsed.integrationMechanism === 'string' && parsed.integrationMechanism
        ? parsed.integrationMechanism
        : INTEGRATION_MECHANISMS[0],
      gpuManufacturer: typeof parsed.gpuManufacturer === 'string' ? parsed.gpuManufacturer : '',
      customGpuManufacturer: typeof parsed.customGpuManufacturer === 'string' ? parsed.customGpuManufacturer : '',
      gpuModels: Array.isArray(parsed.gpuModels)
        ? parsed.gpuModels.filter((m): m is string => typeof m === 'string' && Boolean(m.trim()))
        : [],
      customGpuModels: Array.isArray(parsed.customGpuModels)
        ? parsed.customGpuModels.filter((m): m is string => typeof m === 'string' && Boolean(m.trim()))
        : (typeof (parsed as { customGpuModel?: unknown }).customGpuModel === 'string' &&
            (parsed as { customGpuModel: string }).customGpuModel.trim()
            ? [(parsed as { customGpuModel: string }).customGpuModel.trim()]
            : []),
      dirty: Boolean(parsed.dirty),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    }
  } catch {
    return null
  }
}

function writeDraftBackup(backup: DraftBackupRecord | null) {
  try {
    if (backup) localStorage.setItem(PROVIDER_DRAFT_BACKUP_KEY, JSON.stringify(backup))
    else localStorage.removeItem(PROVIDER_DRAFT_BACKUP_KEY)
  } catch {
    /* ignore storage quota errors */
  }
}

function hasAnyTypedContent(values: DraftValues): boolean {
  return Boolean(
    values.companyName.trim() ||
    values.contactName.trim() ||
    values.businessEmail.trim() ||
    values.regionsText.trim() ||
    values.gpuManufacturer.trim() ||
    values.customGpuManufacturer.trim() ||
    values.gpuModels.length > 0 ||
    values.customGpuModels.length > 0,
  )
}

export default function ProviderOnboardingForm({
  providerId,
  isSuperAdmin,
  flash,
  onProviderChanged,
  onSaved,
  onClose,
  onDirtyChange,
  onRegisterBackHandler,
  embeddedMode = false,
  autoSaveDelayMs = DEFAULT_AUTOSAVE_DELAY_MS,
}: ProviderOnboardingFormProps) {
  const navigate = useNavigate()

  const [companyName, setCompanyName] = useState('')
  const [contactName, setContactName] = useState('')
  const [businessEmail, setBusinessEmail] = useState('')
  const [regionsText, setRegionsText] = useState('')
  const [integrationMechanism, setIntegrationMechanism] = useState<string>(INTEGRATION_MECHANISMS[0])
  const [gpuManufacturer, setGpuManufacturer] = useState('')
  const [customGpuManufacturer, setCustomGpuManufacturer] = useState('')
  const [gpuModels, setGpuModels] = useState<string[]>([])
  const [customGpuModels, setCustomGpuModels] = useState<string[]>([])
  const [customModelDraftInput, setCustomModelDraftInput] = useState('')
  const [customModelInputError, setCustomModelInputError] = useState<string | null>(null)
  const [confirmRemoveOtherOpen, setConfirmRemoveOtherOpen] = useState(false)

  const [provider, setProvider] = useState<ProviderProfile | null>(null)
  const [isLoading, setIsLoading] = useState<boolean>(Boolean(providerId))
  const [loadError, setLoadError] = useState<string | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [isFlushingNav, setIsFlushingNav] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<FieldErrorKey, string>>>({})
  const [saveSuccessMessage, setSaveSuccessMessage] = useState<string | null>(null)
  const [isEditing, setIsEditing] = useState<boolean>(true)

  const [autoSaveStatus, setAutoSaveStatus] = useState<AutoSaveStatus>('idle')
  const [autoSaveError, setAutoSaveError] = useState<string | null>(null)
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null)
  const [navFlushFailed, setNavFlushFailed] = useState(false)

  const formValuesRef = useRef<DraftValues>({
    companyName: '',
    contactName: '',
    businessEmail: '',
    regionsText: '',
    integrationMechanism: INTEGRATION_MECHANISMS[0],
    gpuManufacturer: '',
    customGpuManufacturer: '',
    gpuModels: [],
    customGpuModels: [],
  })
  const providerRef = useRef<ProviderProfile | null>(null)
  const currentProviderIdRef = useRef<string | null>(null)
  const submitLockRef = useRef(false)
  const dirtyVersionRef = useRef(0)
  const savedVersionRef = useRef(0)
  const inFlightSaveRef = useRef<Promise<ProviderProfile | null> | null>(null)
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  const navigateRef = useRef(navigate)
  const onProviderChangedRef = useRef(onProviderChanged)
  const onDirtyChangeRef = useRef(onDirtyChange)
  navigateRef.current = navigate
  onProviderChangedRef.current = onProviderChanged
  onDirtyChangeRef.current = onDirtyChange

  useEffect(() => {
    const busyOrUnsaved =
      autoSaveStatus === 'dirty' ||
      autoSaveStatus === 'saving' ||
      autoSaveStatus === 'error' ||
      isSaving ||
      isSubmitting ||
      isFlushingNav
    onDirtyChangeRef.current?.(busyOrUnsaved)
  }, [autoSaveStatus, isFlushingNav, isSaving, isSubmitting])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current)
    }
  }, [])

  const syncFormValues = useCallback((next: DraftValues, markDirty: boolean) => {
    formValuesRef.current = next
    setCompanyName(next.companyName)
    setContactName(next.contactName)
    setBusinessEmail(next.businessEmail)
    setRegionsText(next.regionsText)
    setIntegrationMechanism(next.integrationMechanism)
    setGpuManufacturer(next.gpuManufacturer)
    setCustomGpuManufacturer(next.customGpuManufacturer)
    setGpuModels(next.gpuModels)
    setCustomGpuModels(next.customGpuModels)

    if (markDirty) {
      dirtyVersionRef.current += 1
      setSaveSuccessMessage(null)
      setFormError(null)
      setNavFlushFailed(false)
      setAutoSaveStatus('dirty')
      setAutoSaveError(null)
      writeDraftBackup({
        ...next,
        providerId: providerRef.current?.id || currentProviderIdRef.current || null,
        dirty: true,
        updatedAt: Date.now(),
      })
    }
  }, [])

  const populateForm = useCallback((record: ProviderProfile, options: { editing?: boolean; preserveLocal?: boolean } = {}) => {
    providerRef.current = record
    currentProviderIdRef.current = record.id
    setProvider(record)

    if (!providerId && record.onboarding_status === 'draft' && !record.archived_at) {
      writeActiveDraftId(record.id)
    } else if (record.onboarding_status === 'submitted' || record.onboarding_status === 'approved') {
      if (readActiveDraftId() === record.id) writeActiveDraftId(null)
      writeDraftBackup(null)
    }

    const canEdit = (record.onboarding_status === 'draft' || record.onboarding_status === 'rejected') && !record.archived_at

    if (!options.preserveLocal) {
      const gpuInfra = extractProviderGpuInfrastructure(record)
      const nextValues: DraftValues = {
        companyName: record.company_name ?? record.name ?? '',
        contactName: record.contact_name || '',
        businessEmail: record.business_email || '',
        regionsText:
          record.operating_regions && record.operating_regions.length > 0
            ? record.operating_regions.join(', ')
            : (record.region || ''),
        integrationMechanism: record.integration_mechanism || INTEGRATION_MECHANISMS[0],
        gpuManufacturer: gpuInfra.manufacturer,
        customGpuManufacturer: gpuInfra.custom_manufacturer || '',
        gpuModels: gpuInfra.models,
        customGpuModels: gpuInfra.custom_models,
      }
      formValuesRef.current = nextValues
      setCompanyName(nextValues.companyName)
      setContactName(nextValues.contactName)
      setBusinessEmail(nextValues.businessEmail)
      setRegionsText(nextValues.regionsText)
      setIntegrationMechanism(nextValues.integrationMechanism)
      setGpuManufacturer(nextValues.gpuManufacturer)
      setCustomGpuManufacturer(nextValues.customGpuManufacturer)
      setGpuModels(nextValues.gpuModels)
      setCustomGpuModels(nextValues.customGpuModels)
      setCustomModelDraftInput('')
      setCustomModelInputError(null)
      setConfirmRemoveOtherOpen(false)
      setFieldErrors({})
      setFormError(null)
      savedVersionRef.current = dirtyVersionRef.current
      if (canEdit) {
        writeDraftBackup({
          ...nextValues,
          providerId: record.id,
          dirty: false,
          updatedAt: Date.now(),
        })
      } else {
        writeDraftBackup(null)
      }
    }

    setIsEditing(options.editing !== undefined ? options.editing && canEdit : canEdit)
  }, [providerId])

  const runSerializedSave = useCallback(
    async (options: { explicitManual?: boolean; keepalive?: boolean } = {}): Promise<ProviderProfile | null> => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
        debounceTimerRef.current = null
      }

      // Wait for any active create/update request so we never issue duplicate POSTs or out-of-order PUTs
      if (inFlightSaveRef.current) {
        try {
          await inFlightSaveRef.current
        } catch {
          // Handled below by inspecting dirtyVersionRef vs savedVersionRef
        }
      }

      if (!isSuperAdmin) return providerRef.current
      const currentRecord = providerRef.current
      if (currentRecord) {
        const editable =
          (currentRecord.onboarding_status === 'draft' || currentRecord.onboarding_status === 'rejected') &&
          !currentRecord.archived_at
        if (!editable) return currentRecord
      }

      const execute = async (): Promise<ProviderProfile | null> => {
        while (true) {
          const targetVersion = dirtyVersionRef.current
          const snapshot = { ...formValuesRef.current }
          const existing = providerRef.current

          const needsCreate = !existing?.id
          const hasDirtyChanges = targetVersion > savedVersionRef.current

          if (!options.explicitManual && !hasDirtyChanges) {
            return existing
          }
          if (!options.explicitManual && needsCreate && !hasAnyTypedContent(snapshot)) {
            return existing
          }
          if (options.explicitManual && !hasDirtyChanges && existing?.id) {
            return existing
          }

          if (mountedRef.current) {
            setAutoSaveStatus('saving')
            setAutoSaveError(null)
          }

          const payload = {
            company_name: snapshot.companyName.trim(),
            contact_name: snapshot.contactName.trim(),
            business_email: snapshot.businessEmail.trim().toLowerCase(),
            operating_regions: parseRegionsText(snapshot.regionsText),
            integration_mechanism: snapshot.integrationMechanism.trim(),
            gpu_infrastructure: {
              manufacturer: snapshot.gpuManufacturer.trim(),
              custom_manufacturer:
                snapshot.gpuManufacturer.trim() === 'Other' ? snapshot.customGpuManufacturer.trim() : '',
              models: snapshot.gpuModels,
              custom_models: snapshot.gpuModels.includes('Other') ? snapshot.customGpuModels : [],
            },
            is_draft: !options.explicitManual,
          }

          const saved = existing?.id
            ? await updateProvider(existing.id, payload, { keepalive: options.keepalive })
            : await createProvider(payload, { keepalive: options.keepalive })

          providerRef.current = saved
          currentProviderIdRef.current = saved.id
          if (!providerId && saved.onboarding_status === 'draft' && !saved.archived_at) {
            writeActiveDraftId(saved.id)
          }

          const newerEditsArrived = dirtyVersionRef.current > targetVersion
          if (!newerEditsArrived) {
            savedVersionRef.current = targetVersion
          }

          if (mountedRef.current) {
            setProvider(saved)
            onProviderChangedRef.current?.(saved)
            if (!embeddedMode && !providerId && saved.id) {
              navigateRef.current(`/dashboard/provider/onboarding?id=${encodeURIComponent(saved.id)}`, { replace: true })
            }
          }

          writeDraftBackup({
            ...formValuesRef.current,
            providerId: saved.id,
            dirty: newerEditsArrived,
            updatedAt: Date.now(),
          })

          if (!newerEditsArrived) {
            if (mountedRef.current) {
              setAutoSaveStatus('saved')
              setAutoSaveError(null)
              setLastSavedAt(new Date().toISOString())
            }
            return saved
          }

          // Newer edits arrived while the request was in flight: loop immediately to save latest snapshot
          options = { ...options, explicitManual: false }
        }
      }

      const promise = execute()
      inFlightSaveRef.current = promise
      try {
        return await promise
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to save draft.'
        writeDraftBackup({
          ...formValuesRef.current,
          providerId: providerRef.current?.id || currentProviderIdRef.current || null,
          dirty: true,
          updatedAt: Date.now(),
        })
        if (mountedRef.current) {
          setAutoSaveStatus('error')
          setAutoSaveError(msg)
        }
        throw err
      } finally {
        if (inFlightSaveRef.current === promise) {
          inFlightSaveRef.current = null
        }
      }
    },
    [embeddedMode, isSuperAdmin, providerId],
  )

  const scheduleAutoSave = useCallback(() => {
    if (!isSuperAdmin) return
    const current = providerRef.current
    if (current && ((current.onboarding_status !== 'draft' && current.onboarding_status !== 'rejected') || current.archived_at)) {
      return
    }
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current)
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null
      void runSerializedSave({ explicitManual: false }).catch(() => {
        /* Error state & backup already preserved in runSerializedSave */
      })
    }, autoSaveDelayMs)
  }, [autoSaveDelayMs, isSuperAdmin, runSerializedSave])

  const loadExistingProvider = useCallback(
    async (id: string, signal?: AbortSignal, options: { silentNotFound?: boolean } = {}) => {
      setIsLoading(true)
      setLoadError(null)
      setFormError(null)
      try {
        const record = await getProvider(id, signal)
        if (signal?.aborted) return

        // If the stored active draft was already submitted/approved/archived and no explicit ?id= was given, start clean
        if (options.silentNotFound && (record.archived_at || record.onboarding_status !== 'draft')) {
          writeActiveDraftId(null)
          setIsLoading(false)
          return
        }

        const backup = readDraftBackup()
        const hasPendingBackup = Boolean(
          backup &&
          backup.dirty &&
          backup.providerId === record.id &&
          (record.onboarding_status === 'draft' || record.onboarding_status === 'rejected') &&
          !record.archived_at,
        )

        if (hasPendingBackup && backup) {
          populateForm(record, { preserveLocal: true })
          syncFormValues(
            {
              companyName: backup.companyName,
              contactName: backup.contactName,
              businessEmail: backup.businessEmail,
              regionsText: backup.regionsText,
              integrationMechanism: backup.integrationMechanism,
              gpuManufacturer: backup.gpuManufacturer,
              customGpuManufacturer: backup.customGpuManufacturer,
              gpuModels: backup.gpuModels,
              customGpuModels: backup.customGpuModels,
            },
            true,
          )
          setIsLoading(false)
          if (!embeddedMode && !providerId && record.id) {
            navigateRef.current(`/dashboard/provider/onboarding?id=${encodeURIComponent(record.id)}`, { replace: true })
          }
          void runSerializedSave({ explicitManual: false }).catch(() => {})
          return
        }

        populateForm(record)
        setAutoSaveStatus('saved')
        setLastSavedAt(record.updated_at || record.created_at || new Date().toISOString())
        if (!embeddedMode && !providerId && record.id) {
          navigateRef.current(`/dashboard/provider/onboarding?id=${encodeURIComponent(record.id)}`, { replace: true })
        }
      } catch (err) {
        if (signal?.aborted) return
        if (options.silentNotFound) {
          writeActiveDraftId(null)
          const backup = readDraftBackup()
          if (backup && backup.dirty && !backup.providerId && hasAnyTypedContent(backup)) {
            syncFormValues(backup, true)
            scheduleAutoSave()
          }
          return
        }
        const msg = err instanceof Error ? err.message : 'Failed to load provider profile.'
        setLoadError(msg)
      } finally {
        if (!signal?.aborted) setIsLoading(false)
      }
    },
    [embeddedMode, populateForm, providerId, runSerializedSave, scheduleAutoSave, syncFormValues],
  )

  const loadExistingProviderRef = useRef(loadExistingProvider)
  const scheduleAutoSaveRef = useRef(scheduleAutoSave)
  const syncFormValuesRef = useRef(syncFormValues)
  loadExistingProviderRef.current = loadExistingProvider
  scheduleAutoSaveRef.current = scheduleAutoSave
  syncFormValuesRef.current = syncFormValues

  useEffect(() => {
    if (providerId) {
      if (currentProviderIdRef.current === providerId) return
      const controller = new AbortController()
      void loadExistingProviderRef.current(providerId, controller.signal)
      return () => controller.abort()
    }

    // Reopening /dashboard/provider/onboarding without ?id=: restore active draft or un-flushed backup if present
    currentProviderIdRef.current = null
    providerRef.current = null
    setProvider(null)
    setLoadError(null)
    setFormError(null)
    setSaveSuccessMessage(null)
    setAutoSaveError(null)
    setLastSavedAt(null)
    setIsEditing(true)
    dirtyVersionRef.current = 0
    savedVersionRef.current = 0

    const activeDraftId = readActiveDraftId()
    const backup = readDraftBackup()

    if (activeDraftId) {
      const controller = new AbortController()
      void loadExistingProviderRef.current(activeDraftId, controller.signal, { silentNotFound: true })
      return () => controller.abort()
    }

    if (backup && backup.dirty && !backup.providerId && hasAnyTypedContent(backup)) {
      syncFormValuesRef.current(
        {
          companyName: backup.companyName,
          contactName: backup.contactName,
          businessEmail: backup.businessEmail,
          regionsText: backup.regionsText,
          integrationMechanism: backup.integrationMechanism,
          gpuManufacturer: backup.gpuManufacturer,
          customGpuManufacturer: backup.customGpuManufacturer,
          gpuModels: backup.gpuModels,
          customGpuModels: backup.customGpuModels,
        },
        true,
      )
      setIsLoading(false)
      scheduleAutoSaveRef.current()
      return
    }

    const empty: DraftValues = {
      companyName: '',
      contactName: '',
      businessEmail: '',
      regionsText: '',
      integrationMechanism: INTEGRATION_MECHANISMS[0],
      gpuManufacturer: '',
      customGpuManufacturer: '',
      gpuModels: [],
      customGpuModels: [],
    }
    formValuesRef.current = empty
    setCompanyName('')
    setContactName('')
    setBusinessEmail('')
    setRegionsText('')
    setIntegrationMechanism(INTEGRATION_MECHANISMS[0])
    setGpuManufacturer('')
    setCustomGpuManufacturer('')
    setGpuModels([])
    setCustomGpuModels([])
    setCustomModelDraftInput('')
    setCustomModelInputError(null)
    setConfirmRemoveOtherOpen(false)
    setFieldErrors({})
    setAutoSaveStatus('idle')
    setIsLoading(false)
  }, [providerId])

  // Protect against browser/tab close while dirty or saving
  useEffect(() => {
    const handlePageHide = () => {
      const hasDirty = dirtyVersionRef.current > savedVersionRef.current
      if (hasDirty) {
        writeDraftBackup({
          ...formValuesRef.current,
          providerId: providerRef.current?.id || currentProviderIdRef.current || null,
          dirty: true,
          updatedAt: Date.now(),
        })
        if (!inFlightSaveRef.current && isSuperAdmin && hasAnyTypedContent(formValuesRef.current)) {
          void runSerializedSave({ explicitManual: false, keepalive: true }).catch(() => {})
        }
      }
    }
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (inFlightSaveRef.current || dirtyVersionRef.current > savedVersionRef.current) {
        e.preventDefault()
        e.returnValue = ''
      }
    }
    window.addEventListener('pagehide', handlePageHide)
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => {
      window.removeEventListener('pagehide', handlePageHide)
      window.removeEventListener('beforeunload', handleBeforeUnload)
    }
  }, [isSuperAdmin, runSerializedSave])

  const handleFieldChange = (patch: Partial<DraftValues>) => {
    const next: DraftValues = { ...formValuesRef.current, ...patch }
    if (next.gpuManufacturer !== 'Other') {
      next.customGpuManufacturer = ''
    }
    if (!next.gpuModels.includes('Other')) {
      next.customGpuModels = []
    }
    const clearedKeys = Object.keys(patch) as Array<keyof DraftValues>
    setFieldErrors((prev) => {
      if (Object.keys(prev).length === 0) return prev
      const updated = { ...prev }
      for (const k of clearedKeys) {
        if (k === 'companyName') delete updated.companyName
        if (k === 'contactName') delete updated.contactName
        if (k === 'businessEmail') delete updated.businessEmail
        if (k === 'regionsText') delete updated.regionsText
        if (k === 'integrationMechanism') delete updated.integrationMechanism
        if (k === 'customGpuManufacturer' || (k === 'gpuManufacturer' && next.gpuManufacturer !== 'Other')) {
          delete updated.customGpuManufacturer
        }
        if (k === 'customGpuModels' || k === 'gpuModels') {
          delete updated.customGpuModels
        }
      }
      if (Object.keys(updated).length === 0) {
        setFormError(null)
      }
      return updated
    })
    syncFormValues(next, true)
    scheduleAutoSave()
  }

  const handleToggleGpuModel = (model: string) => {
    const exists = gpuModels.includes(model)
    if (model === 'Other' && exists && customGpuModels.length > 0) {
      setConfirmRemoveOtherOpen(true)
      return
    }
    const nextModels = exists ? gpuModels.filter((m) => m !== model) : [...gpuModels, model]
    if (!nextModels.includes('Other')) {
      setCustomModelDraftInput('')
      setCustomModelInputError(null)
    }
    handleFieldChange({
      gpuModels: nextModels,
      customGpuModels: nextModels.includes('Other') ? customGpuModels : [],
    })
  }

  const handleConfirmRemoveOther = () => {
    const nextModels = gpuModels.filter((m) => m !== 'Other')
    setConfirmRemoveOtherOpen(false)
    setCustomModelDraftInput('')
    setCustomModelInputError(null)
    handleFieldChange({
      gpuModels: nextModels,
      customGpuModels: [],
    })
  }

  const handleAddCustomGpuModel = () => {
    const trimmed = customModelDraftInput.trim()
    if (!trimmed) {
      setCustomModelInputError('Please enter a GPU model name before adding.')
      return
    }
    if (trimmed.length > 100) {
      setCustomModelInputError('GPU model name must be 100 characters or fewer.')
      return
    }
    const lower = trimmed.toLowerCase()
    const duplicateInCustom = customGpuModels.some((m) => m.toLowerCase() === lower)
    const duplicateInPredefined = GPU_MODEL_OPTIONS.some((m) => m !== 'Other' && m.toLowerCase() === lower)
    if (duplicateInCustom || duplicateInPredefined) {
      setCustomModelInputError(`"${trimmed}" is already included in the GPU models list.`)
      return
    }

    const nextModels = gpuModels.includes('Other') ? gpuModels : [...gpuModels, 'Other']
    const nextCustomModels = [...customGpuModels, trimmed]
    setCustomModelDraftInput('')
    setCustomModelInputError(null)
    handleFieldChange({
      gpuModels: nextModels,
      customGpuModels: nextCustomModels,
    })
  }

  const handleRemoveCustomGpuModel = (modelToRemove: string) => {
    const nextCustomModels = customGpuModels.filter((m) => m !== modelToRemove)
    handleFieldChange({ customGpuModels: nextCustomModels })
  }

  const validateFields = (
    requireAllForSubmit: boolean,
  ): { firstError: string | null; errors: Partial<Record<FieldErrorKey, string>> } => {
    const vals = formValuesRef.current
    const errors: Partial<Record<FieldErrorKey, string>> = {}

    if (vals.companyName.trim().length < 2) {
      errors.companyName = 'Company / Organization Name must be at least 2 characters.'
    }
    if (vals.contactName.trim().length < 2) {
      errors.contactName = 'Primary Infrastructure Contact must be at least 2 characters.'
    }
    if (!EMAIL_RE.test(vals.businessEmail.trim())) {
      errors.businessEmail = 'Please enter a valid Business Email address.'
    }
    if (vals.gpuManufacturer === 'Other' && vals.customGpuManufacturer.trim().length < 2) {
      errors.customGpuManufacturer = 'Please specify the Custom Manufacturer name when "Other" is selected.'
    }
    if (vals.gpuModels.includes('Other') && vals.customGpuModels.length === 0) {
      errors.customGpuModels = 'Please add at least one Custom GPU Model or deselect "Other".'
    }
    if (requireAllForSubmit) {
      if (parseRegionsText(vals.regionsText).length === 0) {
        errors.regionsText = 'At least one Operating Region is required before submitting.'
      }
      if (!vals.integrationMechanism.trim()) {
        errors.integrationMechanism = 'Integration Mechanism is required before submitting.'
      }
    }

    const errorValues = Object.values(errors).filter((msg): msg is string => Boolean(msg))
    return {
      firstError: errorValues.length > 0 ? errorValues[0] : null,
      errors,
    }
  }

  const handleSaveProfile = async (e: FormEvent) => {
    e.preventDefault()
    if (submitLockRef.current || isSaving || isSubmitting) return
    if (!isSuperAdmin) {
      setFormError('Super Admin privileges are required to save provider onboarding profiles.')
      return
    }

    const { firstError, errors } = validateFields(false)
    if (firstError) {
      setFieldErrors(errors)
      setFormError(firstError)
      return
    }
    setFieldErrors({})

    submitLockRef.current = true
    setIsSaving(true)
    setFormError(null)
    setSaveSuccessMessage(null)

    try {
      const saved = await runSerializedSave({ explicitManual: true })
      if (!saved) return
      populateForm(saved, { editing: false })
      const msg = `Provider profile "${saved.company_name || saved.name}" saved in database (${formatOnboardingStatusLabel(saved.onboarding_status)}).`
      setSaveSuccessMessage(msg)
      flash('Provider profile saved', msg)
      onSaved?.(saved)
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save provider profile.'
      setFormError(msg)
      flash('Failed to save provider profile', msg)
    } finally {
      setIsSaving(false)
      submitLockRef.current = false
    }
  }

  const handleSubmitForReview = async () => {
    if (submitLockRef.current || isSaving || isSubmitting) return
    if (!isSuperAdmin) {
      setFormError('Super Admin privileges are required to submit provider onboarding applications.')
      return
    }

    const { firstError, errors } = validateFields(true)
    if (firstError) {
      setFieldErrors(errors)
      setFormError(firstError)
      setIsEditing(true)
      return
    }
    setFieldErrors({})

    submitLockRef.current = true
    setIsSubmitting(true)
    setFormError(null)
    setSaveSuccessMessage(null)

    try {
      const target = await runSerializedSave({ explicitManual: true })
      if (!target) return
      const submitted = await submitProvider(target.id)
      writeActiveDraftId(null)
      writeDraftBackup(null)
      populateForm(submitted, { editing: false })
      onProviderChanged?.(submitted)
      setAutoSaveStatus('saved')
      setLastSavedAt(new Date().toISOString())
      const msg = `Provider application for "${submitted.company_name || submitted.name}" submitted for review.`
      setSaveSuccessMessage(msg)
      flash('Application submitted', msg)
      onSaved?.(submitted)
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to submit provider application.'
      setFormError(msg)
      flash('Submission failed', msg)
    } finally {
      setIsSubmitting(false)
      submitLockRef.current = false
    }
  }

  const exitForm = (latest?: ProviderProfile | null) => {
    if (embeddedMode && onClose) {
      onClose(latest ?? providerRef.current)
      return
    }
    navigate('/dashboard/provider')
  }

  const handleBackToOverview = async () => {
    if (isFlushingNav) return
    const hasPending = Boolean(inFlightSaveRef.current) || dirtyVersionRef.current > savedVersionRef.current
    if (!hasPending || !isSuperAdmin) {
      exitForm(providerRef.current)
      return
    }

    setIsFlushingNav(true)
    setNavFlushFailed(false)
    try {
      const saved = await runSerializedSave({ explicitManual: false })
      exitForm(saved || providerRef.current)
    } catch {
      setNavFlushFailed(true)
      flash('Auto-save failed', 'Draft is preserved locally. Retry saving before leaving or leave anyway.')
    } finally {
      if (mountedRef.current) setIsFlushingNav(false)
    }
  }

  const handleBackToOverviewRef = useRef(handleBackToOverview)
  handleBackToOverviewRef.current = handleBackToOverview

  useEffect(() => {
    if (!onRegisterBackHandler) return
    onRegisterBackHandler(() => {
      void handleBackToOverviewRef.current()
    })
    return () => onRegisterBackHandler(null)
  }, [onRegisterBackHandler])

  const handleStartNewDraft = async () => {
    if (isSaving || isSubmitting || isFlushingNav) return
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    if (inFlightSaveRef.current || dirtyVersionRef.current > savedVersionRef.current) {
      try {
        await runSerializedSave({ explicitManual: false })
      } catch {
        /* ignore if unable to flush old draft; still allow starting new */
      }
    }
    writeActiveDraftId(null)
    writeDraftBackup(null)
    currentProviderIdRef.current = null
    providerRef.current = null
    dirtyVersionRef.current = 0
    savedVersionRef.current = 0
    setProvider(null)
    setFormError(null)
    setSaveSuccessMessage(null)
    setAutoSaveError(null)
    setAutoSaveStatus('idle')
    setLastSavedAt(null)
    setNavFlushFailed(false)
    const empty: DraftValues = {
      companyName: '',
      contactName: '',
      businessEmail: '',
      regionsText: '',
      integrationMechanism: INTEGRATION_MECHANISMS[0],
      gpuManufacturer: '',
      customGpuManufacturer: '',
      gpuModels: [],
      customGpuModels: [],
    }
    formValuesRef.current = empty
    setCompanyName('')
    setContactName('')
    setBusinessEmail('')
    setRegionsText('')
    setIntegrationMechanism(INTEGRATION_MECHANISMS[0])
    setGpuManufacturer('')
    setCustomGpuManufacturer('')
    setGpuModels([])
    setCustomGpuModels([])
    setCustomModelDraftInput('')
    setCustomModelInputError(null)
    setConfirmRemoveOtherOpen(false)
    setIsEditing(true)
    navigate('/dashboard/provider/onboarding', { replace: true })
  }

  const currentStatus: OnboardingStatus = provider?.onboarding_status || 'draft'
  const isLockedStatus =
    currentStatus === 'submitted' ||
    currentStatus === 'under_review' ||
    currentStatus === 'approved' ||
    Boolean(provider?.archived_at)

  if (isLoading) {
    return (
      <div className="mw-panel mw-form-panel">
        <div className="mw-panel-head">
          <div>
            <h3>{providerId ? 'Edit Datacenter Provider' : 'Datacenter Provider Onboarding'}</h3>
            {providerId && (
              <small style={{ color: 'var(--ink-4)', display: 'block', marginTop: 4 }}>
                Update provider information and infrastructure capabilities.
              </small>
            )}
          </div>
          <span className="mw-status">Loading...</span>
        </div>
        <div className="mw-info-box" role="status">
          <Loader2 size={18} className="spin" />
          <span>Loading provider profile from database...</span>
        </div>
      </div>
    )
  }

  if (loadError) {
    return (
      <div className="mw-panel mw-form-panel">
        <div className="mw-panel-head">
          <h3>{providerId ? 'Edit Datacenter Provider' : 'Datacenter Provider Onboarding'}</h3>
          <button type="button" className="mw-link-btn" onClick={() => navigate('/dashboard/provider')}>
            Back to Provider Overview
          </button>
        </div>
        <div role="alert" className="dash-pwd-alert dash-pwd-alert--error">
          <AlertCircle size={18} />
          <span>{loadError}</span>
        </div>
        {providerId && (
          <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
            <button type="button" className="mw-primary" onClick={() => void loadExistingProvider(providerId)}>
              Retry
            </button>
            <button
              type="button"
              className="mw-secondary"
              onClick={() => exitForm(providerRef.current)}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
            >
              <ArrowLeft size={15} />
              {embeddedMode ? 'Back to Details' : 'Return to Overview'}
            </button>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="mw-panel mw-form-panel">
      <div className="mw-panel-head">
        <div>
          <h3>
            {providerId ? 'Edit Datacenter Provider' : 'New Datacenter Provider Onboarding'}
          </h3>
          <small style={{ color: 'var(--ink-4)', display: 'block', marginTop: 4 }}>
            {providerId
              ? 'Update provider information and infrastructure capabilities.'
              : 'Auto-saved as Draft in Supabase (`gpu_providers`). Operational status remains independent of onboarding approval.'}
          </small>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {autoSaveStatus === 'saving' && (
            <span className="mw-status" role="status" aria-live="polite" style={{ gap: 5 }}>
              <Loader2 size={12} className="spin" />
              Saving...
            </span>
          )}
          {autoSaveStatus === 'dirty' && (
            <span className="mw-status" role="status" aria-live="polite">
              Unsaved changes...
            </span>
          )}
          {autoSaveStatus === 'saved' && (
            <span className="mw-status mw-status--approved" role="status" aria-live="polite" style={{ gap: 5 }}>
              <Check size={12} />
              Saved{lastSavedAt ? ` · ${new Date(lastSavedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}` : ''}
            </span>
          )}
          {autoSaveStatus === 'error' && (
            <span className="mw-status mw-status--rejected" role="status" aria-live="polite">
              Save failed
            </span>
          )}
          <OnboardingBadge status={currentStatus} />
          {provider && <OperationalBadge status={provider.status} />}
          {provider && currentStatus === 'draft' && isSuperAdmin && !embeddedMode && (
            <button
              type="button"
              className="mw-secondary"
              onClick={() => void handleStartNewDraft()}
              disabled={isSaving || isSubmitting || isFlushingNav}
              style={{ padding: '4px 10px', minHeight: 28, fontSize: '0.75rem', display: 'inline-flex', alignItems: 'center', gap: 4 }}
            >
              <Plus size={13} />
              New Draft
            </button>
          )}
          <button
            type="button"
            className="mw-link-btn"
            disabled={isFlushingNav}
            onClick={() => void handleBackToOverview()}
            style={{ marginLeft: 4 }}
          >
            {isFlushingNav ? 'Saving & Returning...' : (embeddedMode ? '← Back to Details' : '← Overview')}
          </button>
        </div>
      </div>

      {!isSuperAdmin && (
        <div className="mw-info-box" role="status" style={{ marginBottom: 14 }}>
          <ShieldCheck size={18} />
          <span>
            Read-only view: Creating, editing, or submitting datacenter provider applications requires Super Admin privileges.
          </span>
        </div>
      )}

      {autoSaveStatus === 'error' && autoSaveError && (
        <div role="alert" className="dash-pwd-alert dash-pwd-alert--error" style={{ marginBottom: 14, flexWrap: 'wrap', gap: 10 }}>
          <AlertCircle size={18} />
          <span style={{ flex: 1 }}>
            <strong>Save failed:</strong> {autoSaveError} Your input is preserved locally.
          </span>
          <button
            type="button"
            className="mw-secondary"
            onClick={() => void runSerializedSave({ explicitManual: false }).catch(() => {})}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
          >
            <RotateCcw size={13} />
            Retry Save
          </button>
          {navFlushFailed && (
            <button
              type="button"
              className="mw-secondary"
              onClick={() => exitForm(providerRef.current)}
            >
              Leave Anyway
            </button>
          )}
        </div>
      )}

      {formError && (
        <div role="alert" className="dash-pwd-alert dash-pwd-alert--error" style={{ marginBottom: 14 }}>
          <AlertCircle size={18} />
          <span>{formError}</span>
        </div>
      )}

      {saveSuccessMessage && (
        <div role="status" className="dash-pwd-alert dash-pwd-alert--success" style={{ marginBottom: 14 }}>
          <Check size={18} />
          <span>{saveSuccessMessage}</span>
        </div>
      )}

      {provider && currentStatus === 'rejected' && provider.rejection_reason && (
        <div role="alert" className="dash-pwd-alert dash-pwd-alert--error" style={{ marginBottom: 14 }}>
          <AlertCircle size={18} />
          <span>
            <strong>Application Rejected:</strong> {provider.rejection_reason}
          </span>
        </div>
      )}

      {provider && (!isEditing || isLockedStatus) ? (
        <div className="mw-success" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 16 }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
            <Check size={22} />
            <div style={{ flex: 1 }}>
              <strong>
                {currentStatus === 'draft' && 'Draft provider profile saved to database'}
                {currentStatus === 'submitted' && 'Application submitted for Super Admin review'}
                {currentStatus === 'under_review' && 'Application is currently under review'}
                {currentStatus === 'approved' && 'Provider onboarding approved'}
                {currentStatus === 'rejected' && 'Provider application rejected'}
              </strong>
              <p style={{ marginTop: 4 }}>
                {currentStatus === 'draft' && 'You can continue editing this draft or submit it for Super Admin review once all mandatory fields are complete.'}
                {currentStatus === 'submitted' && `Submitted on ${formatDateTime(provider.submitted_at)}. Profile fields are locked while awaiting review.`}
                {currentStatus === 'under_review' && `Submitted on ${formatDateTime(provider.submitted_at)}. Currently under active Super Admin review.`}
                {currentStatus === 'approved' && `Approved on ${formatDateTime(provider.reviewed_at)}${provider.reviewed_by_email ? ` by ${provider.reviewed_by_email}` : ''}. Operational status is "${formatOperationalStatusLabel(provider.status)}".`}
                {currentStatus === 'rejected' && 'Update the required details and re-submit for review.'}
              </p>
            </div>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
              gap: 12,
              padding: '12px 14px',
              borderRadius: 10,
              border: '1px solid var(--line)',
              background: 'var(--bg-2)',
            }}
          >
            <div>
              <small style={{ color: 'var(--ink-4)', display: 'block' }}>Company / Organization</small>
              <strong>{provider.company_name || provider.name || '—'}</strong>
            </div>
            <div>
              <small style={{ color: 'var(--ink-4)', display: 'block' }}>Primary Contact</small>
              <strong>{provider.contact_name || '—'}</strong>
            </div>
            <div>
              <small style={{ color: 'var(--ink-4)', display: 'block' }}>Business Email</small>
              <strong>{provider.business_email || '—'}</strong>
            </div>
            <div>
              <small style={{ color: 'var(--ink-4)', display: 'block' }}>Operating Regions</small>
              <strong>{provider.operating_regions.length ? provider.operating_regions.join(', ') : '—'}</strong>
            </div>
            <div>
              <small style={{ color: 'var(--ink-4)', display: 'block' }}>Integration Mechanism</small>
              <strong>{provider.integration_mechanism || '—'}</strong>
            </div>
            <div>
              <small style={{ color: 'var(--ink-4)', display: 'block' }}>Onboarding / Operational</small>
              <strong>
                {formatOnboardingStatusLabel(provider.onboarding_status)} / {formatOperationalStatusLabel(provider.status)}
              </strong>
            </div>
            {(() => {
              const summaryGpu = extractProviderGpuInfrastructure(provider)
              if (!summaryGpu.manufacturer && summaryGpu.models.length === 0 && summaryGpu.custom_models.length === 0) return null
              const displayModels = [
                ...summaryGpu.models.filter((m) => m !== 'Other'),
                ...summaryGpu.custom_models,
              ]
              const mfgLabel =
                summaryGpu.manufacturer === 'Other' && summaryGpu.custom_manufacturer
                  ? `Other (${summaryGpu.custom_manufacturer})`
                  : summaryGpu.manufacturer
              return (
                <div style={{ gridColumn: '1 / -1' }}>
                  <small style={{ color: 'var(--ink-4)', display: 'block' }}>GPU Infrastructure</small>
                  <strong>
                    {mfgLabel ? `${mfgLabel} · ` : ''}
                    {displayModels.length > 0 ? displayModels.join(', ') : 'No models declared'}
                  </strong>
                </div>
              )
            })()}
          </div>

          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            {isSuperAdmin && !isLockedStatus && (
              <>
                <button
                  type="button"
                  className="mw-secondary"
                  disabled={isSaving || isSubmitting || isFlushingNav}
                  onClick={() => {
                    setSaveSuccessMessage(null)
                    setFormError(null)
                    setIsEditing(true)
                  }}
                >
                  Edit Profile
                </button>
                <button
                  type="button"
                  className="mw-primary"
                  disabled={isSaving || isSubmitting || isFlushingNav}
                  onClick={() => void handleSubmitForReview()}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}
                >
                  <Send size={15} />
                  {isSubmitting ? 'Submitting...' : 'Submit for Review'}
                </button>
              </>
            )}
            <button
              type="button"
              className="mw-secondary"
              disabled={isFlushingNav}
              onClick={() => void handleBackToOverview()}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
            >
              <ArrowLeft size={15} />
              {isFlushingNav ? 'Saving...' : 'Back to Provider Overview'}
            </button>
          </div>
        </div>
      ) : (
        <form
          className="mw-form mw-onboarding-form"
          onSubmit={handleSaveProfile}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.target as HTMLElement)?.tagName === 'INPUT') {
              e.preventDefault()
            }
          }}
          noValidate
        >
          {/* Section A: Provider Company Information */}
          <section className="mw-onboarding-section" aria-label="Provider Company Information">
            <div className="mw-onboarding-section-head">
              <strong>Provider Company Information</strong>
              <small>Core legal entity, primary infrastructure contact, and regional integration profile.</small>
            </div>
            <div className="mw-onboarding-company-grid">
              <label className={fieldErrors.companyName ? 'has-error' : ''}>
                Company / Organization Name
                <input
                  required
                  aria-invalid={Boolean(fieldErrors.companyName)}
                  disabled={!isSuperAdmin || isSaving || isSubmitting}
                  value={companyName}
                  onChange={(e) => handleFieldChange({ companyName: e.target.value })}
                  placeholder="e.g. Yotta Sovereign Infrastructure Ltd"
                />
                {fieldErrors.companyName && <small className="mw-field-error">{fieldErrors.companyName}</small>}
              </label>
              <label className={fieldErrors.contactName ? 'has-error' : ''}>
                Primary Infrastructure Contact
                <input
                  required
                  aria-invalid={Boolean(fieldErrors.contactName)}
                  disabled={!isSuperAdmin || isSaving || isSubmitting}
                  value={contactName}
                  onChange={(e) => handleFieldChange({ contactName: e.target.value })}
                  placeholder="Full Name"
                />
                {fieldErrors.contactName && <small className="mw-field-error">{fieldErrors.contactName}</small>}
              </label>
              <label className={fieldErrors.businessEmail ? 'has-error' : ''}>
                Business Email
                <input
                  required
                  type="email"
                  aria-invalid={Boolean(fieldErrors.businessEmail)}
                  disabled={!isSuperAdmin || isSaving || isSubmitting}
                  value={businessEmail}
                  onChange={(e) => handleFieldChange({ businessEmail: e.target.value })}
                  placeholder="infra@datacenter.in"
                />
                {fieldErrors.businessEmail && <small className="mw-field-error">{fieldErrors.businessEmail}</small>}
              </label>
              <label className={fieldErrors.regionsText ? 'has-error' : ''}>
                Operating Regions
                <input
                  aria-invalid={Boolean(fieldErrors.regionsText)}
                  disabled={!isSuperAdmin || isSaving || isSubmitting}
                  value={regionsText}
                  onChange={(e) => handleFieldChange({ regionsText: e.target.value })}
                  placeholder="Navi Mumbai, Delhi NCR (comma-separated)"
                />
                {fieldErrors.regionsText && <small className="mw-field-error">{fieldErrors.regionsText}</small>}
              </label>
              <label className={`mw-field-span-full ${fieldErrors.integrationMechanism ? 'has-error' : ''}`}>
                Integration Mechanism
                <select
                  aria-invalid={Boolean(fieldErrors.integrationMechanism)}
                  disabled={!isSuperAdmin || isSaving || isSubmitting}
                  value={integrationMechanism}
                  onChange={(e) => handleFieldChange({ integrationMechanism: e.target.value })}
                >
                  {INTEGRATION_MECHANISMS.map((mech) => (
                    <option key={mech} value={mech}>
                      {mech}
                    </option>
                  ))}
                </select>
                {fieldErrors.integrationMechanism && <small className="mw-field-error">{fieldErrors.integrationMechanism}</small>}
              </label>
            </div>
          </section>

          {/* Section B: GPU Infrastructure Details (full-width below Company Information) */}
          <section className="mw-gpu-infra-section mw-onboarding-section--full" aria-label="GPU Infrastructure Details">
            <div className="mw-gpu-infra-head">
              <strong>GPU Infrastructure Details</strong>
              <small>Declared capabilities only; GPU listings, quantities &amp; pricing are managed separately.</small>
            </div>
            <label>
              GPU Manufacturer
              <select
                aria-label="GPU Manufacturer"
                disabled={!isSuperAdmin || isSaving || isSubmitting}
                value={gpuManufacturer}
                onChange={(e) => handleFieldChange({ gpuManufacturer: e.target.value })}
              >
                <option value="">Select manufacturer (optional)</option>
                {GPU_MANUFACTURERS.map((mfg) => (
                  <option key={mfg} value={mfg}>
                    {mfg}
                  </option>
                ))}
              </select>
            </label>
            {gpuManufacturer === 'Other' && (
              <label className={fieldErrors.customGpuManufacturer ? 'has-error' : ''}>
                Specify Other Manufacturer
                <input
                  aria-label="Specify Other Manufacturer"
                  aria-invalid={Boolean(fieldErrors.customGpuManufacturer)}
                  disabled={!isSuperAdmin || isSaving || isSubmitting}
                  value={customGpuManufacturer}
                  onChange={(e) => handleFieldChange({ customGpuManufacturer: e.target.value })}
                  placeholder="Enter manufacturer name (e.g. Cerebras, Intel, Huawei)"
                />
                {fieldErrors.customGpuManufacturer && (
                  <small className="mw-field-error">{fieldErrors.customGpuManufacturer}</small>
                )}
              </label>
            )}
            <div className="mw-gpu-models-field">
              <span className="mw-gpu-models-label">GPU Models Offered</span>
              <div className="mw-gpu-models-grid mw-gpu-models-grid--wide" role="group" aria-label="GPU Models Offered">
                {GPU_MODEL_OPTIONS.map((model) => {
                  const checked = gpuModels.includes(model)
                  return (
                    <label
                      key={model}
                      className={`mw-gpu-model-option ${checked ? 'is-selected' : ''}`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!isSuperAdmin || isSaving || isSubmitting}
                        onChange={() => handleToggleGpuModel(model)}
                      />
                      <span>{model}</span>
                    </label>
                  )
                })}
              </div>
              {fieldErrors.customGpuModels && (
                <small className="mw-field-error">{fieldErrors.customGpuModels}</small>
              )}
            </div>
            {gpuModels.includes('Other') && (
              <div className="mw-custom-gpu-entry">
                <label>
                  Add Custom GPU Model
                  <div className="mw-custom-gpu-input-row">
                    <input
                      aria-label="Add Custom GPU Model"
                      disabled={!isSuperAdmin || isSaving || isSubmitting}
                      value={customModelDraftInput}
                      onChange={(e) => {
                        setCustomModelDraftInput(e.target.value)
                        if (customModelInputError) setCustomModelInputError(null)
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          e.stopPropagation()
                          handleAddCustomGpuModel()
                        }
                      }}
                      placeholder="Enter model name (e.g. Sahith, B200) and press Enter"
                    />
                    <button
                      type="button"
                      className="mw-secondary"
                      disabled={!isSuperAdmin || isSaving || isSubmitting}
                      onClick={handleAddCustomGpuModel}
                      style={{ whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: 5 }}
                    >
                      <Plus size={14} />
                      Add
                    </button>
                  </div>
                </label>
                {customModelInputError && (
                  <small className="mw-custom-gpu-error" role="alert">
                    {customModelInputError}
                  </small>
                )}
                {customGpuModels.length > 0 && (
                  <div className="mw-custom-gpu-chips" role="list" aria-label="Added Custom GPU Models">
                    {customGpuModels.map((model) => (
                      <span key={model} role="listitem" className="mw-gpu-chip">
                        <span>{model}</span>
                        <button
                          type="button"
                          className="mw-gpu-chip-remove"
                          aria-label={`Remove ${model}`}
                          disabled={!isSuperAdmin || isSaving || isSubmitting}
                          onClick={() => handleRemoveCustomGpuModel(model)}
                        >
                          <X size={12} />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>
          <div className="mw-info-box">
            <ShieldCheck size={18} />
            <span>
              Changes auto-save as a draft in Supabase as you type. Submitting explicitly transitions the application to review; Super Admin approval is required before operational activation.
            </span>
          </div>
          <div className="mw-onboarding-actions">
            <button
              className="mw-primary"
              type="submit"
              disabled={!isSuperAdmin || isSaving || isSubmitting || isFlushingNav}
            >
              {isSaving ? 'Saving...' : 'Save Provider Profile'}
            </button>
            <button
              className="mw-secondary"
              type="button"
              disabled={!isSuperAdmin || isSaving || isSubmitting || isFlushingNav}
              onClick={() => void handleSubmitForReview()}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
            >
              <Send size={14} />
              {isSubmitting ? 'Submitting...' : 'Save & Submit for Review'}
            </button>
            <button
              type="button"
              className="mw-secondary"
              disabled={isSaving || isSubmitting || isFlushingNav}
              onClick={() => void handleBackToOverview()}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
            >
              <ArrowLeft size={14} />
              {isFlushingNav ? 'Saving...' : (embeddedMode ? 'Back to Details' : 'Back to Overview')}
            </button>
            {provider && (
              <button
                type="button"
                className="mw-secondary"
                disabled={isSaving || isSubmitting || isFlushingNav}
                onClick={() => {
                  if (embeddedMode) void handleBackToOverview()
                  else setIsEditing(false)
                }}
              >
                Cancel
              </button>
            )}
          </div>
        </form>
      )}

      {confirmRemoveOtherOpen && (
        <div
          className="mw-modal-backdrop mw-modal-backdrop--top"
          role="dialog"
          aria-modal="true"
          aria-label="Remove Custom GPU Models Confirmation"
        >
          <div className="mw-modal" style={{ maxWidth: 460, width: '92%' }}>
            <div className="mw-modal-head">
              <h3>Remove Custom GPU Models?</h3>
              <button
                type="button"
                className="mw-icon-btn"
                aria-label="Cancel removing Other"
                onClick={() => setConfirmRemoveOtherOpen(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="mw-modal-body">
              <div className="mw-info-box">
                <AlertCircle size={18} />
                <span>
                  Deselecting <strong>Other</strong> will remove {customGpuModels.length} added custom GPU model{customGpuModels.length === 1 ? '' : 's'}:{' '}
                  <strong>{customGpuModels.join(', ')}</strong>.
                </span>
              </div>
            </div>
            <div className="mw-modal-foot">
              <button type="button" className="mw-secondary" onClick={() => setConfirmRemoveOtherOpen(false)}>
                Keep "Other"
              </button>
              <button type="button" className="mw-primary" onClick={handleConfirmRemoveOther}>
                Remove Custom Models
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
