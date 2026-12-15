/**
 * Deployments — launch and manage GPU instances through the provider adapter API (8001 `/api/v1/gpu/*`).
 * Prices, providers and connection details come from the server; this page never sets them.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import {
  Activity,
  Check,
  ChevronLeft,
  Clock,
  Copy,
  ExternalLink,
  Eye,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  Search,
  Server,
  Square,
  Tag,
  Trash2,
  Wallet,
  X,
  Zap,
} from 'lucide-react'
import { usePageMeta } from '../../../lib/hooks'
import { MODELS } from '../../../data/gpus'
import { listSshKeys } from '../data/developer'
import { CustomerApiError } from '../data/http'
import {
  canonicalOfferId,
  explainUnavailableOffer,
  filterDeployments,
  formatOfferHourlyRate,
  matchGpuOffering,
  selectBurn,
  toDeploymentView,
  type DeploymentView,
} from '../data/marketplace'
import { formatCurrency, formatDeploymentTimestamp, formatInteger, humaniseCode } from '../data/selectors'
import {
  createGpuDeployment,
  fetchGpuDeploymentEvents,
  fetchGpuDeployments,
  fetchGpuOfferings,
  fetchGpuProviders,
  quoteGpuDeployment,
  runGpuDeploymentAction,
  type GpuDeploymentAction,
  type GpuDeploymentEvent,
  type GpuDeploymentQuote,
  type GpuOffering,
  announceNotificationsChanged,
} from '../data/serviceClients'
import { useOptionalCustomerWorkspace } from '../data/WorkspaceContext'
import { useAsyncResource } from '../data/useAsyncResource'
import { getSection, sectionHref } from '../navigation'
import { signOutToLogin } from '../shell/CustomerShell'
import { ConfirmDialog, Dialog } from '../ui/Dialog'
import {
  Button,
  ButtonLink,
  Card,
  DataTable,
  Notice,
  PageHeader,
  Stat,
  StatusPill,
  type Column,
} from '../ui/primitives'
import { EmptyState, ErrorState, LoadingBlock } from '../ui/states'

type StatusFilter = 'all' | 'running' | 'provisioning' | 'stopped'

const PRESET_DURATIONS = [4, 12, 24, 72] as const
const DEFAULT_DURATION_HOURS = 24
const MIN_DURATION_HOURS = 1
const MAX_DURATION_HOURS = 168
const CHECKOUT_COUPON_STORAGE_KEY = 'inferxe_checkout_coupon'

function readStoredCouponCode(): string {
  try {
    return (window.sessionStorage.getItem(CHECKOUT_COUPON_STORAGE_KEY) || '').trim().toUpperCase()
  } catch {
    return ''
  }
}

const offerKey = (o: GpuOffering) => `${o.provider_id}:${o.gpu_id}`
const newIdempotencyKey = () =>
  globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`

const ACTION_DONE: Record<GpuDeploymentAction, string> = {
  stop: 'stopped',
  resume: 'resumed',
  terminate: 'terminated',
}

const EVENT_TONE: Record<string, 'success' | 'warning' | 'danger' | 'info' | 'neutral'> = {
  initiated: 'info',
  provisioning: 'warning',
  running: 'success',
  stopped: 'neutral',
  resumed: 'info',
  failed: 'danger',
  terminated: 'danger',
}

const EVENT_LABEL: Record<string, string> = {
  initiated: 'Deployment Initiated',
  provisioning: 'Deployment Provisioning',
  running: 'Deployment Running',
  stopped: 'Deployment Stopped',
  resumed: 'Deployment Resumed',
  failed: 'Deployment Failed',
  terminated: 'Deployment Terminated',
}

const DEPLOYABLE_MODELS = MODELS.slice(0, 2)

export default function DeploymentsPage() {
  const section = getSection('deployments')
  usePageMeta(section.label, section.description)
  const [searchParams, setSearchParams] = useSearchParams()
  const workspaceCtx = useOptionalCustomerWorkspace()

  const deployments = useAsyncResource(fetchGpuDeployments, { cacheKey: 'gpu-deployments' })
  const rows = useMemo(() => (deployments.state.data ?? []).map(toDeploymentView), [deployments.state.data])

  // Filter & Search states
  const [searchQuery, setSearchQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')

  // Action states
  const [busyId, setBusyId] = useState<string | null>(null)
  const actionInFlightRef = useRef<Set<string>>(new Set())
  const [actionError, setActionError] = useState<string | null>(null)
  const [actionSuccess, setActionSuccess] = useState<string | null>(null)
  const [terminateError, setTerminateError] = useState<string | null>(null)
  const [createError, setCreateError] = useState<string | null>(null)

  // Dialog states
  const [createOpen, setCreateOpen] = useState(false)
  const [selectedDeployment, setSelectedDeployment] = useState<DeploymentView | null>(null)
  const [terminateTarget, setTerminateTarget] = useState<DeploymentView | null>(null)
  const [copiedText, setCopiedText] = useState<string | null>(null)

  // Deployment history events for the open Details dialog
  const [eventsState, setEventsState] = useState<{
    items: GpuDeploymentEvent[]
    loading: boolean
    loadingMore: boolean
    error: string | null
    hasMore: boolean
  }>({ items: [], loading: false, loadingMore: false, error: null, hasMore: false })
  const [eventsRefreshTick, setEventsRefreshTick] = useState(0)

  // Create form: offerings, providers, SSH keys, and wallet balance load only while the dialog is open.
  const offerings = useAsyncResource(fetchGpuOfferings, { cacheKey: 'gpu-offerings', enabled: createOpen })
  const providersRes = useAsyncResource(fetchGpuProviders, { cacheKey: 'gpu-providers', enabled: createOpen })
  const sshKeys = useAsyncResource(listSshKeys, { cacheKey: 'ssh-keys', enabled: createOpen })
  const allOfferings = useMemo(() => offerings.state.data ?? [], [offerings.state.data])
  const offers = useMemo(
    () => allOfferings.filter((o) => o.is_available && o.available_quantity > 0),
    [allOfferings],
  )
  const [formData, setFormData] = useState({ name: '', modelName: DEPLOYABLE_MODELS[1].name, offerKey: '', sshKeyIds: [] as string[] })
  const [offerIdHint, setOfferIdHint] = useState('')
  const [gpuHint, setGpuHint] = useState('')
  const [gpuIdHint, setGpuIdHint] = useState('')
  const [vramHint, setVramHint] = useState<number | null>(null)
  const [providerHint, setProviderHint] = useState('')
  const [regionHint, setRegionHint] = useState('')
  const [unlockGpuSelection, setUnlockGpuSelection] = useState(false)
  const [llmOriginated, setLlmOriginated] = useState(false)
  const [idempotencyKey, setIdempotencyKey] = useState(newIdempotencyKey)
  const [createSubmitting, setCreateSubmitting] = useState(false)
  const submitLockRef = useRef(false)

  // Prepaid reservation duration, coupon & authoritative quote state
  const [durationHours, setDurationHours] = useState<number>(DEFAULT_DURATION_HOURS)
  const [customDurationMode, setCustomDurationMode] = useState(false)
  const [customDurationText, setCustomDurationText] = useState(String(DEFAULT_DURATION_HOURS))
  const [couponInput, setCouponInput] = useState('')
  const [appliedCoupon, setAppliedCoupon] = useState<string | null>(null)
  const [couponApplying, setCouponApplying] = useState(false)
  const [couponFeedback, setCouponFeedback] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null)
  const [quoteNonce, setQuoteNonce] = useState(0)
  const [quoteState, setQuoteState] = useState<{
    loading: boolean
    data: GpuDeploymentQuote | null
    error: string | null
  }>({ loading: false, data: null, error: null })
  const quoteSeqRef = useRef(0)
  const hasGpuConstraint = Boolean(offerIdHint.trim() || gpuHint.trim() || gpuIdHint.trim())
  const isGpuLocked = hasGpuConstraint && !unlockGpuSelection
  const offerMatchCriteria = useMemo(
    () => ({
      offerId: offerIdHint,
      gpu: gpuHint,
      gpuId: gpuIdHint,
      vramGb: vramHint,
      provider: providerHint,
      region: regionHint,
    }),
    [offerIdHint, gpuHint, gpuIdHint, vramHint, providerHint, regionHint],
  )
  const matchedOffer = useMemo(
    () => matchGpuOffering(offers, offerMatchCriteria),
    [offers, offerMatchCriteria],
  )
  const matchedUnavailableOffer = useMemo(
    () => (!matchedOffer ? matchGpuOffering(allOfferings, offerMatchCriteria) : undefined),
    [matchedOffer, allOfferings, offerMatchCriteria],
  )
  const unavailableDiagnostic = useMemo(
    () => explainUnavailableOffer(offerMatchCriteria, allOfferings, providersRes.state.data ?? []),
    [offerMatchCriteria, allOfferings, providersRes.state.data],
  )
  const selectedOffer = isGpuLocked
    ? matchedOffer
    : offers.find((o) => offerKey(o) === formData.offerKey) ?? offers[0]

  const parsedCustomHours = useMemo(() => {
    if (!customDurationMode) return durationHours
    const cleaned = customDurationText.trim()
    if (!/^\d+$/.test(cleaned)) return null
    const val = Number(cleaned)
    return val >= MIN_DURATION_HOURS && val <= MAX_DURATION_HOURS ? val : null
  }, [customDurationMode, customDurationText, durationHours])
  const effectiveDurationHours = customDurationMode ? parsedCustomHours : durationHours
  const durationError =
    customDurationMode && parsedCustomHours === null
      ? `Enter a whole number of hours between ${MIN_DURATION_HOURS} and ${MAX_DURATION_HOURS}.`
      : null

  // Pre-fill from URL query params (e.g. from GPU Marketplace or Wishlist "Select & Deploy →")
  const refreshOfferings = offerings.refresh
  const refreshProviders = providersRes.refresh
  useEffect(() => {
    const offerIdParam = searchParams.get('offer_id')
    const gpuParam = searchParams.get('gpu')
    const gpuIdParam = searchParams.get('gpu_id')
    const vramParam = Number(searchParams.get('vram_gb') || '')
    const providerParam = searchParams.get('provider')
    const regionParam = searchParams.get('region')
    const modelParam = searchParams.get('model')
    const couponParam = (searchParams.get('coupon') || readStoredCouponCode()).trim().toUpperCase()
    if (offerIdParam || gpuParam || gpuIdParam || modelParam || searchParams.get('action') === 'new') {
      const model =
        (modelParam && DEPLOYABLE_MODELS.find((m) => m.name.toLowerCase().includes(modelParam.toLowerCase()))) ||
        DEPLOYABLE_MODELS[1]
      setFormData((f) => ({
        ...f,
        name: f.name || `${model.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-endpoint`,
        modelName: model.name,
        offerKey: '',
      }))
      setOfferIdHint(offerIdParam ?? '')
      setGpuHint(gpuParam ?? '')
      setGpuIdHint(gpuIdParam ?? '')
      setVramHint(Number.isFinite(vramParam) && vramParam > 0 ? Math.round(vramParam) : null)
      setProviderHint(providerParam ?? '')
      setRegionHint(regionParam ?? '')
      setUnlockGpuSelection(false)
      setCreateError(null)
      setLlmOriginated(Boolean(modelParam && modelParam.trim()))
      setDurationHours(DEFAULT_DURATION_HOURS)
      setCustomDurationMode(false)
      setCustomDurationText(String(DEFAULT_DURATION_HOURS))
      setCouponInput(couponParam)
      setAppliedCoupon(couponParam || null)
      setCouponFeedback(null)
      setIdempotencyKey(newIdempotencyKey())
      setCreateOpen(true)
    }
  }, [searchParams])

  const handleOpenCreate = () => {
    const storedCoupon = readStoredCouponCode()
    setOfferIdHint('')
    setGpuHint('')
    setGpuIdHint('')
    setVramHint(null)
    setProviderHint('')
    setRegionHint('')
    setUnlockGpuSelection(false)
    setLlmOriginated(false)
    setCreateError(null)
    setDurationHours(DEFAULT_DURATION_HOURS)
    setCustomDurationMode(false)
    setCustomDurationText(String(DEFAULT_DURATION_HOURS))
    setCouponInput(storedCoupon)
    setAppliedCoupon(storedCoupon || null)
    setCouponFeedback(null)
    setIdempotencyKey(newIdempotencyKey())
    setFormData((f) => ({ ...f, offerKey: '' }))
    if (offerings.state.data) refreshOfferings()
    if (providersRes.state.data) refreshProviders()
    setCreateOpen(true)
  }

  // Clear query params and transient modal state when create dialog closes
  const handleCloseCreate = () => {
    setCreateOpen(false)
    setOfferIdHint('')
    setGpuHint('')
    setGpuIdHint('')
    setVramHint(null)
    setProviderHint('')
    setRegionHint('')
    setUnlockGpuSelection(false)
    setLlmOriginated(false)
    setCreateError(null)
    setCouponFeedback(null)
    setQuoteState({ loading: false, data: null, error: null })
    if (
      searchParams.get('model') ||
      searchParams.get('offer_id') ||
      searchParams.get('gpu') ||
      searchParams.get('gpu_id') ||
      searchParams.get('vram_gb') ||
      searchParams.get('provider') ||
      searchParams.get('region') ||
      searchParams.get('listing_id') ||
      searchParams.get('coupon') ||
      searchParams.get('action')
    ) {
      const next = new URLSearchParams(searchParams)
      next.delete('model')
      next.delete('offer_id')
      next.delete('gpu')
      next.delete('gpu_id')
      next.delete('vram_gb')
      next.delete('provider')
      next.delete('region')
      next.delete('listing_id')
      next.delete('coupon')
      next.delete('action')
      setSearchParams(next, { replace: true })
    }
  }

  // Summary counts
  const runningCount = rows.filter((d) => (d.recordedStatus ?? '').toLowerCase() === 'running').length
  const provisioningCount = rows.filter((d) => (d.recordedStatus ?? '').toLowerCase() === 'provisioning').length
  const stoppedCount = rows.filter((d) => {
    const s = (d.recordedStatus ?? '').toLowerCase()
    return s === 'stopped' || s === 'terminated' || s === 'failed'
  }).length

  const burn = useMemo(() => selectBurn(rows, 'INR'), [rows])
  const hourlySpendLabel = burn.perHour !== null && burn.perHour > 0
    ? `${formatCurrency(burn.perHour, 'INR').replace(/\.00$/, '')}/hr`
    : '₹0/hr'

  // Poll deployments and notifications while any instance is still provisioning
  const refreshDeployments = deployments.refresh
  useEffect(() => {
    if (provisioningCount === 0) return
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      refreshDeployments()
      announceNotificationsChanged()
    }, 5000)
    return () => window.clearInterval(timer)
  }, [provisioningCount, refreshDeployments])

  const selectedDeploymentId = selectedDeployment?.id ?? null
  const selectedDeploymentStatus = selectedDeployment?.recordedStatus ?? null

  // Keep open Deployment Details synced when deployments list refreshes or finishes provisioning
  useEffect(() => {
    if (!selectedDeploymentId) return
    const fresh = rows.find((r) => r.id === selectedDeploymentId)
    if (!fresh) return
    setSelectedDeployment((prev) => {
      if (!prev || prev.id !== fresh.id) return prev
      if (
        prev.recordedStatus === fresh.recordedStatus &&
        prev.endpointUrl === fresh.endpointUrl &&
        prev.errorMessage === fresh.errorMessage &&
        prev.stoppedAt === fresh.stoppedAt &&
        prev.startedAt === fresh.startedAt
      ) {
        return prev
      }
      return fresh
    })
  }, [rows, selectedDeploymentId])

  // Fetch deployment history only while the Details modal is open
  useEffect(() => {
    if (!selectedDeploymentId) {
      setEventsState({ items: [], loading: false, loadingMore: false, error: null, hasMore: false })
      return
    }
    const ac = new AbortController()
    setEventsState((prev) => ({ ...prev, loading: true, error: null }))
    fetchGpuDeploymentEvents(selectedDeploymentId, { limit: 20, offset: 0, signal: ac.signal })
      .then((page) => {
        if (ac.signal.aborted) return
        setEventsState({
          items: page.events,
          loading: false,
          loadingMore: false,
          error: null,
          hasMore: page.hasMore,
        })
      })
      .catch((err) => {
        if (ac.signal.aborted) return
        setEventsState({
          items: [],
          loading: false,
          loadingMore: false,
          error: err instanceof Error ? err.message : 'Could not load deployment history.',
          hasMore: false,
        })
      })
    return () => ac.abort()
  }, [selectedDeploymentId, selectedDeploymentStatus, eventsRefreshTick])

  const loadOlderEvents = useCallback(async () => {
    if (!selectedDeploymentId || eventsState.loadingMore || !eventsState.hasMore) return
    setEventsState((prev) => ({ ...prev, loadingMore: true, error: null }))
    try {
      const page = await fetchGpuDeploymentEvents(selectedDeploymentId, {
        limit: 20,
        offset: eventsState.items.length,
      })
      setEventsState((prev) => {
        const seen = new Set(prev.items.map((e) => e.id))
        const merged = [...prev.items, ...page.events.filter((e) => !seen.has(e.id))]
        return {
          items: merged,
          loading: false,
          loadingMore: false,
          error: null,
          hasMore: page.hasMore,
        }
      })
    } catch (err) {
      setEventsState((prev) => ({
        ...prev,
        loadingMore: false,
        error: err instanceof Error ? err.message : 'Could not load older deployment history.',
      }))
    }
  }, [selectedDeploymentId, eventsState.loadingMore, eventsState.hasMore, eventsState.items.length])

  // Filtered rows for the table
  const filteredRows = useMemo(
    () => filterDeployments(rows, searchQuery, statusFilter),
    [rows, searchQuery, statusFilter],
  )

  const openTerminateDialog = (d: DeploymentView) => {
    setTerminateError(null)
    setTerminateTarget(d)
  }

  const closeTerminateDialog = () => {
    if (terminateTarget && actionInFlightRef.current.has(terminateTarget.id)) return
    setTerminateError(null)
    setTerminateTarget(null)
  }

  const handleAction = async (d: DeploymentView, action: GpuDeploymentAction) => {
    if (actionInFlightRef.current.has(d.id)) return
    actionInFlightRef.current.add(d.id)
    setBusyId(d.id)
    if (action === 'terminate') {
      setTerminateError(null)
    } else {
      setActionError(null)
    }
    setActionSuccess(null)
    try {
      const updated = await runGpuDeploymentAction(d.id, action)
      setActionSuccess(`Deployment "${d.name}" ${ACTION_DONE[action]} (now ${humaniseCode(updated.status)}).`)
      if (action === 'terminate') {
        setTerminateTarget(null)
        setTerminateError(null)
      }
      if (selectedDeploymentId === d.id) {
        setSelectedDeployment(toDeploymentView(updated))
        setEventsRefreshTick((t) => t + 1)
      }
      announceNotificationsChanged()
      deployments.refresh()
    } catch (err) {
      const message = err instanceof Error ? err.message : `Could not ${action} the deployment.`
      if (action === 'terminate') {
        setTerminateError(message)
      } else {
        setActionError(message)
      }
      deployments.refresh()
    } finally {
      actionInFlightRef.current.delete(d.id)
      setBusyId((curr) => (curr === d.id ? null : curr))
    }
  }

  const toggleSshKey = (id: string) =>
    setFormData((f) => ({
      ...f,
      sshKeyIds: f.sshKeyIds.includes(id) ? f.sshKeyIds.filter((k) => k !== id) : [...f.sshKeyIds, id],
    }))

  const selectedOfferCanonicalId = selectedOffer ? canonicalOfferId(selectedOffer) : ''
  const selectedOfferGpuId = selectedOffer?.gpu_id ?? ''
  const selectedOfferProviderId = selectedOffer?.provider_id ?? ''
  const selectedOfferRegion = selectedOffer?.region ?? ''
  const selectedOfferPricingType: 'on_demand' | 'spot' =
    selectedOffer?.pricing_type === 'spot' ? 'spot' : 'on_demand'

  // Fetch authoritative backend quote whenever modal selection, duration, or applied coupon changes.
  useEffect(() => {
    if (!createOpen || !selectedOfferGpuId || effectiveDurationHours === null) {
      if (!createOpen || !selectedOfferGpuId) {
        setQuoteState({ loading: false, data: null, error: null })
      }
      return
    }

    const seq = ++quoteSeqRef.current
    const controller = new AbortController()
    setQuoteState((prev) => ({ ...prev, loading: true, error: null }))

    quoteGpuDeployment(
      {
        gpu_id: selectedOfferGpuId,
        offer_id: selectedOfferCanonicalId,
        provider_id: selectedOfferProviderId,
        region: selectedOfferRegion,
        pricing_type: selectedOfferPricingType,
        duration_hours: effectiveDurationHours,
        ...(appliedCoupon ? { coupon_code: appliedCoupon } : {}),
      },
      controller.signal,
    )
      .then((res) => {
        if (controller.signal.aborted || seq !== quoteSeqRef.current) return
        setQuoteState({ loading: false, data: res, error: null })
        if (res.coupon) {
          setCouponFeedback({
            tone: 'success',
            text: res.coupon.description
              ? `${res.coupon.code} applied — ${res.coupon.description}.`
              : `Coupon ${res.coupon.code} applied.`,
          })
        }
      })
      .catch((err) => {
        if (controller.signal.aborted || (err as { name?: string })?.name === 'AbortError') return
        if (seq !== quoteSeqRef.current) return
        const message = err instanceof Error ? err.message : 'Unable to calculate quote right now.'
        if (appliedCoupon && err instanceof CustomerApiError && (err.status === 400 || err.status === 404 || err.status === 422)) {
          setCouponFeedback({ tone: 'danger', text: message })
          setAppliedCoupon(null)
          return
        }
        setQuoteState((prev) => ({ loading: false, data: prev.data, error: message }))
      })

    return () => controller.abort()
  }, [
    createOpen,
    selectedOfferGpuId,
    selectedOfferCanonicalId,
    selectedOfferProviderId,
    selectedOfferRegion,
    selectedOfferPricingType,
    effectiveDurationHours,
    appliedCoupon,
    quoteNonce,
  ])

  const selectPresetDuration = (hours: number) => {
    setCreateError(null)
    setCustomDurationMode(false)
    setCustomDurationText(String(hours))
    if (hours !== durationHours) {
      setDurationHours(hours)
      setIdempotencyKey(newIdempotencyKey())
    }
  }

  const handleApplyCoupon = async () => {
    const candidate = couponInput.trim().toUpperCase()
    if (!candidate) {
      setCouponFeedback({ tone: 'danger', text: 'Enter a coupon code to apply.' })
      return
    }
    if (!selectedOffer || effectiveDurationHours === null) {
      setCouponFeedback({ tone: 'danger', text: 'Select an available GPU and valid duration first.' })
      return
    }
    setCouponApplying(true)
    setCouponFeedback(null)
    setCreateError(null)
    try {
      const seq = ++quoteSeqRef.current
      const res = await quoteGpuDeployment({
        gpu_id: selectedOffer.gpu_id,
        offer_id: canonicalOfferId(selectedOffer),
        provider_id: selectedOffer.provider_id,
        region: selectedOffer.region,
        pricing_type: selectedOffer.pricing_type === 'spot' ? 'spot' : 'on_demand',
        duration_hours: effectiveDurationHours,
        coupon_code: candidate,
      })
      if (seq !== quoteSeqRef.current) return
      setAppliedCoupon(res.coupon?.code ?? candidate)
      setCouponInput(res.coupon?.code ?? candidate)
      setQuoteState({ loading: false, data: res, error: null })
      setIdempotencyKey(newIdempotencyKey())
      setCouponFeedback({
        tone: 'success',
        text: res.coupon?.description
          ? `${res.coupon.code} applied — ${res.coupon.description}.`
          : `Coupon ${res.coupon?.code ?? candidate} applied.`,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Coupon code could not be validated.'
      setAppliedCoupon(null)
      setCouponFeedback({ tone: 'danger', text: msg })
      setQuoteNonce((n) => n + 1)
    } finally {
      setCouponApplying(false)
    }
  }

  const handleRemoveCoupon = () => {
    setCouponInput('')
    setAppliedCoupon(null)
    setCouponFeedback(null)
    setCreateError(null)
    setIdempotencyKey(newIdempotencyKey())
    try {
      window.sessionStorage.removeItem(CHECKOUT_COUPON_STORAGE_KEY)
    } catch {
      // ignore storage failures
    }
  }

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (createSubmitting || submitLockRef.current) return
    if (!formData.name.trim()) {
      setCreateError('Endpoint name cannot be empty.')
      return
    }
    if (effectiveDurationHours === null) {
      setCreateError(durationError ?? `Duration must be between ${MIN_DURATION_HOURS} and ${MAX_DURATION_HOURS} hours.`)
      return
    }
    if (!selectedOffer || !selectedOffer.is_available || selectedOffer.available_quantity <= 0) {
      setCreateError('The selected GPU offer is not available right now. Please refresh or choose another GPU.')
      refreshOfferings()
      return
    }
    submitLockRef.current = true
    setCreateSubmitting(true)
    setCreateError(null)
    setActionError(null)
    try {
      // 1. Revalidate live provider availability right before submitting.
      const latestOfferings = await fetchGpuOfferings()
      const liveAvailable = latestOfferings.filter((o) => o.is_available && o.available_quantity > 0)
      const confirmedOffer = matchGpuOffering(liveAvailable, {
        offerId: canonicalOfferId(selectedOffer),
        gpu: selectedOffer.name,
        gpuId: selectedOffer.gpu_id,
        vramGb: selectedOffer.vram_gb,
        provider: selectedOffer.provider_id,
        region: selectedOffer.region,
      })
      if (!confirmedOffer) {
        refreshOfferings()
        refreshProviders()
        setCreateError(
          `${selectedOffer.name} on ${selectedOffer.provider_id} (${selectedOffer.region}) is no longer available. Live offerings have been refreshed.`,
        )
        return
      }

      // 2. Revalidate authoritative quote & wallet balance before creating reservation/deployment.
      const confirmedOfferId = canonicalOfferId(confirmedOffer)
      const confirmedPricingType: 'on_demand' | 'spot' = confirmedOffer.pricing_type === 'spot' ? 'spot' : 'on_demand'
      const freshQuote = await quoteGpuDeployment({
        gpu_id: confirmedOffer.gpu_id,
        offer_id: confirmedOfferId,
        provider_id: confirmedOffer.provider_id,
        region: confirmedOffer.region,
        pricing_type: confirmedPricingType,
        duration_hours: effectiveDurationHours,
        ...(appliedCoupon ? { coupon_code: appliedCoupon } : {}),
      })
      setQuoteState({ loading: false, data: freshQuote, error: null })

      if (freshQuote.sufficient_balance === false && freshQuote.available_balance_inr !== null) {
        const shortfall = Math.max(0, freshQuote.total_inr - freshQuote.available_balance_inr)
        setCreateError(
          `Insufficient wallet balance. Available ${formatCurrency(freshQuote.available_balance_inr, 'INR')}, payable ${formatCurrency(freshQuote.total_inr, 'INR')} (short by ${formatCurrency(shortfall, 'INR')}). Add funds in Billing & Wallet.`,
        )
        return
      }

      // 3. Create deployment (server reserves wallet hold, links order/coupon, and provisions GPU).
      const created = await createGpuDeployment({
        name: formData.name.trim(),
        model_name: formData.modelName,
        gpu_id: confirmedOffer.gpu_id,
        offer_id: confirmedOfferId,
        provider_id: confirmedOffer.provider_id,
        region: confirmedOffer.region,
        pricing_type: confirmedPricingType,
        duration_hours: effectiveDurationHours,
        ...(appliedCoupon ? { coupon_code: appliedCoupon } : {}),
        ssh_key_ids: formData.sshKeyIds,
        idempotency_key: idempotencyKey,
        ...(llmOriginated ? { source_portal: 'llm' as const } : {}),
      })
      setIdempotencyKey(newIdempotencyKey())
      if (created.status === 'failed') {
        // A retry with the kept key returns the earlier attempt's record; it failed, so the next try starts fresh.
        setCreateError(`Deployment "${created.name}" could not be launched. Any reserved wallet funds have been released.`)
        announceNotificationsChanged()
        workspaceCtx?.refresh()
        return
      }
      try {
        window.sessionStorage.removeItem(CHECKOUT_COUPON_STORAGE_KEY)
      } catch {
        // ignore storage failures
      }
      const holdMsg = created.wallet_reservation_id
        ? ` · ${effectiveDurationHours}h prepaid hold (${formatCurrency(freshQuote.total_inr, 'INR')})`
        : ''
      setActionSuccess(`Deployment "${created.name}" launched (${humaniseCode(created.status)})${holdMsg}.`)
      setFormData((f) => ({ ...f, name: '', sshKeyIds: [] }))
      handleCloseCreate()
      announceNotificationsChanged()
      workspaceCtx?.refresh()
    } catch (err) {
      // A 4xx means the request was refused, so the next try needs a new key. Network errors and 5xx keep the key:
      // a gateway timeout does not end the backend request, and a retry returns its record instead of a second GPU.
      const isClientRefusal = err instanceof CustomerApiError && err.status !== null && err.status < 500
      if (isClientRefusal) {
        setIdempotencyKey(newIdempotencyKey())
        if (err.status === 402) {
          setQuoteNonce((n) => n + 1)
        } else if (err.status === 404 || err.status === 409 || err.status === 422) {
          refreshOfferings()
        }
      }
      setCreateError(err instanceof Error ? err.message : 'Failed to create deployment.')
      announceNotificationsChanged()
      workspaceCtx?.refresh()
    } finally {
      submitLockRef.current = false
      setCreateSubmitting(false)
      deployments.refresh()
    }
  }

  const copyToClipboard = async (textToCopy: string, label: string) => {
    try {
      await navigator.clipboard.writeText(textToCopy)
      setCopiedText(label)
      setTimeout(() => setCopiedText(null), 2000)
    } catch {
      // ignore
    }
  }

  const columns: Column<DeploymentView>[] = [
    {
      key: 'name',
      header: 'ENDPOINT NAME',
      render: (d) => (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span className="cx-keycell__name">{d.name}</span>
          <span className="cx-mono cx-muted cx-deploy-id" title={d.id}>
            {d.id.length > 20 ? `${d.id.slice(0, 8)}…${d.id.slice(-6)}` : d.id}
          </span>
        </div>
      ),
    },
    {
      key: 'model',
      header: 'MODEL',
      render: (d) => <span className="cx-deploy-model">{d.model ?? <span className="cx-muted">—</span>}</span>,
    },
    {
      key: 'gpu',
      header: 'GPU',
      render: (d) => <span className="cx-deploy-gpu">{d.gpu ?? <span className="cx-muted">—</span>}</span>,
    },
    {
      key: 'region',
      header: 'REGION',
      render: (d) => <span className="cx-deploy-region">{d.region ?? <span className="cx-muted">—</span>}</span>,
    },
    {
      key: 'rate',
      header: 'RATE',
      render: (d) =>
        d.hourlyRate !== null && d.currency ? (
          <span className="cx-mono cx-deploy-rate">
            {formatCurrency(d.hourlyRate, d.currency).replace(/\.00$/, '')}/hr
          </span>
        ) : (
          <span className="cx-muted">—</span>
        ),
    },
    {
      key: 'status',
      header: 'STATUS',
      render: (d) => {
        const s = (d.recordedStatus ?? '').toLowerCase()
        if (s === 'running') {
          return <StatusPill tone="success" dot>Running</StatusPill>
        }
        if (s === 'provisioning') {
          return <StatusPill tone="warning" dot>Provisioning</StatusPill>
        }
        if (s === 'stopped') {
          return <StatusPill tone="neutral">Stopped</StatusPill>
        }
        if (s === 'terminated' || s === 'failed') {
          return <StatusPill tone="danger">{humaniseCode(d.recordedStatus || 'failed')}</StatusPill>
        }
        return <StatusPill tone="info">{d.recordedStatus ? humaniseCode(d.recordedStatus) : 'No status'}</StatusPill>
      },
    },
    {
      key: 'createdAt',
      header: 'CREATED (IST)',
      render: (d) => (
        <span className="cx-mono cx-deploy-created-cell">
          {formatDeploymentTimestamp(d.createdAt)}
        </span>
      ),
    },
    {
      key: 'actions',
      header: <span className="cx-sr-only">Actions</span>,
      render: (d) => {
        const s = (d.recordedStatus ?? '').toLowerCase()
        const isBusy = busyId === d.id
        return (
          <div className="cx-deploy-actions">
            {s === 'running' ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => handleAction(d, 'stop')}
                disabled={isBusy}
                aria-label={`Stop deployment ${d.name}`}
                title="Stop instance (billing for compute pauses)"
              >
                <Square size={13} style={{ fill: 'currentColor' }} />
                <span className="cx-btn-text">Stop</span>
              </Button>
            ) : s === 'stopped' ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => handleAction(d, 'resume')}
                disabled={isBusy}
                aria-label={`Resume deployment ${d.name}`}
                title="Resume instance"
              >
                <Play size={13} style={{ fill: 'currentColor' }} />
                <span className="cx-btn-text">Resume</span>
              </Button>
            ) : null}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setSelectedDeployment(d)}
              aria-label={`View details for ${d.name}`}
              title="Deployment details and history"
            >
              <Eye size={13} />
            </Button>
            {s !== 'terminated' ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => openTerminateDialog(d)}
                disabled={isBusy}
                aria-label={`Terminate deployment ${d.name}`}
                title="Terminate instance"
                className="cx-btn--danger-ghost"
              >
                <Trash2 size={13} />
              </Button>
            ) : null}
          </div>
        )
      },
    },
  ]

  const listState = deployments.state
  const endpointUrl = selectedDeployment?.endpointUrl ?? null

  return (
    <>
      <div className="cx-deploy-context-nav">
        <Link to="/dashboard/app" className="cx-breadcrumb-link">
          <ChevronLeft size={14} /> Back to overview
        </Link>
      </div>

      <PageHeader
        title="Deployments"
        description="Manage your model endpoints and deployment lifecycle."
        actions={
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <Button
              variant="primary"
              onClick={handleOpenCreate}
              aria-label="New deployment"
            >
              <Plus size={15} style={{ marginRight: 4 }} /> New Deployment
            </Button>
            <Button
              variant="secondary"
              onClick={deployments.refresh}
              disabled={listState.status === 'loading'}
              aria-label="Refresh deployments" data-tip="Refresh"
            >
              <RefreshCw size={15} className={listState.status === 'loading' ? 'cx-spin' : undefined} />
            </Button>
          </div>
        }
      />

      {actionError ? (
        <Notice tone="danger" icon={<X size={16} />}>
          {actionError}
        </Notice>
      ) : null}

      {actionSuccess ? (
        <Notice tone="info" icon={<Check size={16} />}>
          {actionSuccess}
        </Notice>
      ) : null}

      {/* 4 Summary Stat Cards */}
      <div className="cx-grid cx-grid--4" role="list" aria-label="Deployments summary">
        <Card as="div">
          <div role="listitem">
            <Stat
              icon={<Server size={15} />}
              label="TOTAL DEPLOYMENTS"
              value={formatInteger(rows.length)}
              hint={`${formatInteger(rows.length)} configured instance${rows.length === 1 ? '' : 's'}`}
            />
          </div>
        </Card>
        <Card as="div">
          <div role="listitem">
            <Stat
              icon={<Activity size={15} />}
              label="RUNNING ENDPOINTS"
              value={formatInteger(runningCount)}
              hint={runningCount > 0 ? 'Actively serving inference' : 'No active endpoints'}
            />
          </div>
        </Card>
        <Card as="div">
          <div role="listitem">
            <Stat
              icon={<Clock size={15} />}
              label="PROVISIONING"
              value={formatInteger(provisioningCount)}
              hint={provisioningCount > 0 ? 'Allocating sovereign compute' : 'None in queue'}
            />
          </div>
        </Card>
        <Card as="div">
          <div role="listitem">
            <Stat
              icon={<Zap size={15} />}
              label="HOURLY SPEND"
              value={hourlySpendLabel}
              hint="Active deployment burn rate"
            />
          </div>
        </Card>
      </div>

      {/* Main Table Card with Toolbar */}
      <Card flush className="cx-section" aria-labelledby="cx-deploy-title">
        <div className="cx-card__pad cx-deploy-toolbar-wrap">
          <div className="cx-deploy-toolbar-head">
            <div>
              <h2 id="cx-deploy-title" className="cx-deploy-toolbar-title">Model Deployments</h2>
              <p className="cx-deploy-toolbar-sub">
                Deploy serverless and dedicated LLM inference endpoints across sovereign clusters.
              </p>
            </div>
            <div className="cx-deploy-toolbar-actions">
              <Button variant="primary" size="sm" onClick={handleOpenCreate}>
                <Plus size={14} style={{ marginRight: 4 }} /> New Deployment
              </Button>
            </div>
          </div>

          {/* Search & Filter Bar */}
          <div className="cx-deploy-filter-bar">
            <div className="cx-deploy-search">
              <Search size={15} className="cx-deploy-search-icon" />
              <input
                type="text"
                placeholder="Search by name, model, GPU, or region…"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                aria-label="Search deployments"
                className="cx-input cx-deploy-search-input"
              />
              {searchQuery ? (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="cx-deploy-search-clear"
                  aria-label="Clear search"
                >
                  <X size={14} />
                </button>
              ) : null}
            </div>

            <div className="cx-deploy-status-pills" role="tablist" aria-label="Filter by status">
              <button
                type="button"
                className={`cx-deploy-pill-btn ${statusFilter === 'all' ? 'cx-deploy-pill-btn--active' : ''}`}
                onClick={() => setStatusFilter('all')}
              >
                All <span className="cx-deploy-pill-count">{rows.length}</span>
              </button>
              <button
                type="button"
                className={`cx-deploy-pill-btn ${statusFilter === 'running' ? 'cx-deploy-pill-btn--active' : ''}`}
                onClick={() => setStatusFilter('running')}
              >
                Running <span className="cx-deploy-pill-count">{runningCount}</span>
              </button>
              <button
                type="button"
                className={`cx-deploy-pill-btn ${statusFilter === 'provisioning' ? 'cx-deploy-pill-btn--active' : ''}`}
                onClick={() => setStatusFilter('provisioning')}
              >
                Provisioning <span className="cx-deploy-pill-count">{provisioningCount}</span>
              </button>
              <button
                type="button"
                className={`cx-deploy-pill-btn ${statusFilter === 'stopped' ? 'cx-deploy-pill-btn--active' : ''}`}
                onClick={() => setStatusFilter('stopped')}
              >
                Stopped <span className="cx-deploy-pill-count">{stoppedCount}</span>
              </button>
            </div>
          </div>
        </div>

        {/* Content States */}
        {listState.status === 'error' && !listState.data ? (
          <ErrorState
            error={listState.error}
            onRetry={deployments.refresh}
            onSignIn={() => void signOutToLogin()}
            what="your deployments"
            compact
          />
        ) : !listState.data ? (
          <div className="cx-card__pad">
            <LoadingBlock lines={4} label="Loading deployments" />
          </div>
        ) : (
          <DataTable
            caption="Endpoint Instances"
            columns={columns}
            rows={filteredRows}
            rowKey={(d) => d.id}
            stackOnMobile
            empty={
              <EmptyState
                compact
                icon={<Rocket size={26} />}
                title={rows.length === 0 ? 'No deployment records' : 'No deployments match your filter'}
                body={
                  rows.length === 0
                    ? 'You have not deployed any model endpoints yet. Select sovereign GPU capacity from the marketplace or launch a dedicated LLM endpoint.'
                    : 'Try clearing your search query or switching status filters to view configured instances.'
                }
                actions={
                  rows.length === 0 ? (
                    <>
                      <Button variant="primary" size="sm" onClick={handleOpenCreate}>
                        <Plus size={14} style={{ marginRight: 4 }} /> New Deployment
                      </Button>
                      <ButtonLink to={sectionHref(getSection('gpus'))} variant="secondary" size="sm">
                        Browse GPU Marketplace <ExternalLink size={13} style={{ marginLeft: 4 }} />
                      </ButtonLink>
                    </>
                  ) : (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setSearchQuery('')
                        setStatusFilter('all')
                      }}
                    >
                      Clear filters
                    </Button>
                  )
                }
              />
            }
          />
        )}
      </Card>

      {/* New Deployment Dialog */}
      <Dialog
        open={createOpen}
        title="Deploy New Model Endpoint"
        description="Configure your GPU reservation duration, apply a promotional coupon, and pay via prepaid wallet."
        size="wide"
        onClose={handleCloseCreate}
        dismissible={!createSubmitting}
        footer={
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', width: '100%' }}>
            <Button variant="secondary" onClick={handleCloseCreate} disabled={createSubmitting}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={handleCreateSubmit}
              disabled={
                createSubmitting ||
                !formData.name.trim() ||
                !selectedOffer ||
                effectiveDurationHours === null ||
                quoteState.loading ||
                quoteState.data?.sufficient_balance === false
              }
            >
              {createSubmitting ? (
                <>
                  <RefreshCw size={14} className="cx-spin" style={{ marginRight: 6 }} /> Confirming & Deploying…
                </>
              ) : (
                <>Confirm & Deploy →</>
              )}
            </Button>
          </div>
        }
      >
        <form onSubmit={handleCreateSubmit} className="cx-deploy-form">
          {createError ? (
            <Notice tone="danger" icon={<X size={16} />}>
              {createError}
            </Notice>
          ) : null}
          <div className="cx-form-group">
            <label className="cx-label" htmlFor="cx-deploy-name">
              Endpoint Name <span className="cx-required">*</span>
            </label>
            <input
              id="cx-deploy-name"
              type="text"
              className="cx-input"
              placeholder="e.g. llama3-70b-customer-service"
              value={formData.name}
              maxLength={100}
              onChange={(e) => setFormData({ ...formData, name: e.target.value })}
              required
              autoFocus
            />
            <span className="cx-hint">A name to recognise this deployment by.</span>
          </div>

          <div className="cx-form-group">
            <label className="cx-label" htmlFor="cx-deploy-model">
              Model Selection
            </label>
            <select
              id="cx-deploy-model"
              className="cx-input cx-select"
              value={formData.modelName}
              onChange={(e) => setFormData({ ...formData, modelName: e.target.value })}
            >
              {DEPLOYABLE_MODELS.map((m) => (
                <option key={m.id} value={m.name}>
                  {m.name} ({m.params}B · {m.family})
                </option>
              ))}
            </select>
          </div>

          <div className="cx-form-group">
            <label className="cx-label" htmlFor="cx-deploy-gpu">
              GPU Hardware
            </label>
            {isGpuLocked ? (
              <>
                <input
                  id="cx-deploy-gpu"
                  type="text"
                  className="cx-input"
                  value={selectedOffer ? selectedOffer.name : (gpuHint || gpuIdHint)}
                  readOnly
                />
                {offerings.state.status === 'error' ? (
                  <span className="cx-hint" role="alert">
                    Could not load available GPUs: {offerings.state.error.message}
                  </span>
                ) : !offerings.state.data ? (
                  <span className="cx-hint">Checking GPU availability…</span>
                ) : !selectedOffer ? (
                  <div className="cx-deploy-unavailable-wrap">
                    <span className="cx-hint" role="alert">
                      {unavailableDiagnostic}
                    </span>
                    {offers.length > 0 ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          setCreateError(null)
                          setUnlockGpuSelection(true)
                          setFormData((f) => ({ ...f, offerKey: offerKey(offers[0]) }))
                        }}
                      >
                        Choose another available GPU
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </>
            ) : offerings.state.status === 'error' ? (
              <span className="cx-hint" role="alert">
                Could not load available GPUs: {offerings.state.error.message}
              </span>
            ) : !offerings.state.data ? (
              <span className="cx-hint">Loading available GPUs…</span>
            ) : offers.length === 0 ? (
              <span className="cx-hint" role="alert">No GPUs are available right now.</span>
            ) : (
              <select
                id="cx-deploy-gpu"
                className="cx-input cx-select"
                value={selectedOffer ? offerKey(selectedOffer) : ''}
                onChange={(e) => {
                  setCreateError(null)
                  setFormData({ ...formData, offerKey: e.target.value })
                }}
              >
                {offers.map((o) => (
                  <option key={offerKey(o)} value={offerKey(o)}>
                    {o.name} ({o.vram_gb} GB) · {o.provider_id} · {o.region} — {formatOfferHourlyRate(o)}
                    {o.pricing_type === 'spot' ? ' (spot)' : ''}
                  </option>
                ))}
              </select>
            )}
          </div>

          <fieldset className="cx-form-group">
            <legend className="cx-label">SSH Keys (optional)</legend>
            {sshKeys.state.status === 'error' ? (
              <span className="cx-hint" role="alert">Could not load your SSH keys: {sshKeys.state.error.message}</span>
            ) : !sshKeys.state.data ? (
              <span className="cx-hint">Loading your SSH keys…</span>
            ) : sshKeys.state.data.length === 0 ? (
              <span className="cx-hint">
                No SSH keys yet. <Link to={sectionHref(getSection('ssh-keys'))}>Add one</Link> to get shell access.
              </span>
            ) : (
              sshKeys.state.data.map((k) => (
                <label key={k.id} className="cx-check">
                  <input
                    type="checkbox"
                    checked={formData.sshKeyIds.includes(k.id)}
                    onChange={() => toggleSshKey(k.id)}
                  />
                  <span>
                    {k.name} <span className="cx-mono cx-muted">{k.fingerprint}</span>
                  </span>
                </label>
              ))
            )}
            <span className="cx-hint">Selected public keys are installed on the instance for SSH login.</span>
          </fieldset>

          <div className="cx-deploy-checkout-grid">
            <div className="cx-deploy-checkout-left">
              <div className="cx-form-group">
                <span className="cx-label">GPU Reservation Duration</span>
                <div className="cx-duration-pills" role="group" aria-label="GPU reservation duration">
                  {PRESET_DURATIONS.map((h) => {
                    const active = !customDurationMode && durationHours === h
                    return (
                      <button
                        key={h}
                        type="button"
                        className={`cx-duration-pill${active ? ' is-active' : ''}`}
                        onClick={() => selectPresetDuration(h)}
                        aria-pressed={active}
                      >
                        {h} Hours
                      </button>
                    )
                  })}
                  <button
                    type="button"
                    className={`cx-duration-pill${customDurationMode ? ' is-active' : ''}`}
                    onClick={() => {
                      setCreateError(null)
                      setCustomDurationMode(true)
                      setCustomDurationText(String(durationHours))
                    }}
                    aria-pressed={customDurationMode}
                  >
                    Custom
                  </button>
                </div>
                {customDurationMode ? (
                  <div className="cx-custom-duration-row">
                    <input
                      id="cx-deploy-custom-duration"
                      type="number"
                      min={MIN_DURATION_HOURS}
                      max={MAX_DURATION_HOURS}
                      step={1}
                      className="cx-input"
                      aria-label="Custom duration hours"
                      value={customDurationText}
                      onChange={(e) => {
                        setCustomDurationText(e.target.value)
                        setIdempotencyKey(newIdempotencyKey())
                      }}
                    />
                    <span className="cx-hint">Integer hours ({MIN_DURATION_HOURS}–{MAX_DURATION_HOURS} hrs max)</span>
                  </div>
                ) : null}
                {durationError ? (
                  <span className="cx-hint cx-text-danger" role="alert">{durationError}</span>
                ) : null}
              </div>

              <div className="cx-form-group">
                <label className="cx-label" htmlFor="cx-deploy-coupon">
                  Promotional Coupon
                </label>
                <div className="cx-coupon-row">
                  <input
                    id="cx-deploy-coupon"
                    type="text"
                    className="cx-input cx-mono"
                    placeholder="e.g. INFERXE10, FRIEND15, LAUNCH50"
                    value={couponInput}
                    maxLength={40}
                    onChange={(e) => setCouponInput(e.target.value.toUpperCase())}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        void handleApplyCoupon()
                      }
                    }}
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => void handleApplyCoupon()}
                    disabled={couponApplying || !selectedOffer || effectiveDurationHours === null}
                  >
                    {couponApplying ? 'Applying…' : 'Apply'}
                  </Button>
                  {appliedCoupon ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={handleRemoveCoupon}
                      aria-label="Remove applied coupon"
                    >
                      Remove
                    </Button>
                  ) : null}
                </div>
                {couponFeedback ? (
                  <span
                    className={`cx-hint ${couponFeedback.tone === 'success' ? 'cx-text-success' : 'cx-text-danger'}`}
                    role="status"
                  >
                    {couponFeedback.text}
                  </span>
                ) : null}
              </div>

              <div className="cx-deploy-calc-summary">
                <div className="cx-deploy-calc-row">
                  <span className="cx-muted">GPU ID:</span>
                  <span className="cx-mono">
                    {selectedOffer
                      ? selectedOffer.gpu_id
                      : matchedUnavailableOffer
                        ? matchedUnavailableOffer.gpu_id
                        : '—'}
                  </span>
                </div>
                <div className="cx-deploy-calc-row">
                  <span className="cx-muted">Offer ID:</span>
                  <span className="cx-mono">
                    {selectedOffer
                      ? canonicalOfferId(selectedOffer)
                      : matchedUnavailableOffer
                        ? canonicalOfferId(matchedUnavailableOffer)
                        : '—'}
                  </span>
                </div>
                <div className="cx-deploy-calc-row">
                  <span className="cx-muted">VRAM:</span>
                  <span className="cx-mono">
                    {selectedOffer
                      ? `${selectedOffer.vram_gb} GB`
                      : matchedUnavailableOffer
                        ? `${matchedUnavailableOffer.vram_gb} GB`
                        : '—'}
                  </span>
                </div>
                <div className="cx-deploy-calc-row">
                  <span className="cx-muted">Provider · Region:</span>
                  <span className="cx-mono">
                    {selectedOffer
                      ? `${selectedOffer.provider_name || selectedOffer.provider_id} · ${selectedOffer.region}`
                      : '—'}
                  </span>
                </div>
                <div className="cx-deploy-calc-row">
                  <span className="cx-muted">Availability:</span>
                  <span>
                    {selectedOffer ? (
                      <StatusPill tone="success" dot>
                        {selectedOffer.available_quantity} available ({selectedOffer.pricing_type === 'spot' ? 'spot' : 'on-demand'})
                      </StatusPill>
                    ) : isGpuLocked && offerings.state.data ? (
                      <StatusPill tone="danger">Unavailable</StatusPill>
                    ) : (
                      <span className="cx-muted">—</span>
                    )}
                  </span>
                </div>
                <div className="cx-deploy-calc-row">
                  <span className="cx-muted">Initial State:</span>
                  <StatusPill tone="warning" dot>Provisioning</StatusPill>
                </div>
              </div>
            </div>

            <div className="cx-deploy-checkout-right">
              <div className="cx-deploy-calc-summary" aria-label="Cost Breakdown">
                <div className="cx-deploy-summary-head">
                  <span className="cx-label">Cost Breakdown</span>
                  {quoteState.loading ? (
                    <span className="cx-hint">Updating quote…</span>
                  ) : null}
                </div>
                {quoteState.error && !quoteState.data ? (
                  <div className="cx-deploy-quote-err">
                    <span className="cx-hint cx-text-danger" role="alert">{quoteState.error}</span>
                    <Button type="button" variant="ghost" size="sm" onClick={() => setQuoteNonce((n) => n + 1)}>
                      Retry quote
                    </Button>
                  </div>
                ) : quoteState.data ? (
                  <>
                    <div className="cx-deploy-calc-row">
                      <span className="cx-muted">GPU & Provider:</span>
                      <span className="cx-mono">
                        {quoteState.data.gpu_model} · {quoteState.data.provider_name || quoteState.data.provider_id}
                      </span>
                    </div>
                    <div className="cx-deploy-calc-row">
                      <span className="cx-muted">Hourly GPU Price:</span>
                      <span className="cx-mono cx-deploy-rate-bold">
                        {formatCurrency(quoteState.data.hourly_rate_inr, 'INR').replace(/\.00$/, '')}/hr
                      </span>
                    </div>
                    <div className="cx-deploy-calc-row">
                      <span className="cx-muted">Reservation Duration:</span>
                      <span className="cx-mono">{quoteState.data.duration_hours} Hours</span>
                    </div>
                    <div className="cx-deploy-calc-row">
                      <span className="cx-muted">Base Compute Cost:</span>
                      <span className="cx-mono">{formatCurrency(quoteState.data.base_cost_inr, 'INR')}</span>
                    </div>
                    {quoteState.data.discount_inr > 0 ? (
                      <div className="cx-deploy-calc-row">
                        <span className="cx-muted">
                          Discount{quoteState.data.coupon ? ` (${quoteState.data.coupon.code})` : ''}:
                        </span>
                        <span className="cx-mono cx-text-success">
                          −{formatCurrency(quoteState.data.discount_inr, 'INR')}
                        </span>
                      </div>
                    ) : null}
                    <div className="cx-deploy-calc-row">
                      <span className="cx-muted">GST ({Math.round(quoteState.data.tax_rate * 100)}%):</span>
                      <span className="cx-mono">{formatCurrency(quoteState.data.tax_inr, 'INR')}</span>
                    </div>
                    <div className="cx-deploy-calc-row cx-deploy-breakdown-total">
                      <span>Final Amount Payable (Hold):</span>
                      <span className="cx-mono">{formatCurrency(quoteState.data.total_inr, 'INR')}</span>
                    </div>
                  </>
                ) : (
                  <div className="cx-deploy-calc-row">
                    <span className="cx-muted">Estimated Hourly Burn:</span>
                    <span className="cx-mono cx-deploy-rate-bold">
                      {formatOfferHourlyRate(selectedOffer)}
                    </span>
                  </div>
                )}
              </div>

              <div className="cx-deploy-wallet-card" aria-label="Payment Method">
                <div className="cx-deploy-summary-head">
                  <span className="cx-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Wallet size={14} aria-hidden="true" /> Prepaid Wallet
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setQuoteNonce((n) => n + 1)}
                    disabled={quoteState.loading || !selectedOffer}
                    aria-label="Refresh wallet balance"
                  >
                    <RefreshCw size={12} className={quoteState.loading ? 'cx-spin' : ''} style={{ marginRight: 4 }} />
                    Refresh
                  </Button>
                </div>

                {quoteState.data?.available_balance_inr !== null && quoteState.data?.available_balance_inr !== undefined ? (
                  <>
                    <div className="cx-deploy-calc-row">
                      <span className="cx-muted">Available Balance:</span>
                      <span className="cx-mono cx-deploy-rate-bold">
                        {formatCurrency(quoteState.data.available_balance_inr, 'INR')}
                      </span>
                    </div>
                    {quoteState.data.held_amount_inr && quoteState.data.held_amount_inr > 0 ? (
                      <div className="cx-deploy-calc-row">
                        <span className="cx-muted">Currently Reserved:</span>
                        <span className="cx-mono">
                          {formatCurrency(quoteState.data.held_amount_inr, 'INR')}
                        </span>
                      </div>
                    ) : null}
                    {quoteState.data.sufficient_balance === false ? (
                      <div className="cx-deploy-shortfall" role="alert">
                        <p className="cx-deploy-shortfall-text">
                          Insufficient wallet balance — short by{' '}
                          <strong>
                            {formatCurrency(
                              Math.max(0, quoteState.data.total_inr - quoteState.data.available_balance_inr),
                              'INR',
                            )}
                          </strong>
                          . Add funds before deploying.
                        </p>
                        <Link
                          to={sectionHref(getSection('billing'))}
                          className="cx-deploy-topup-link"
                        >
                          Add Money in Billing & Wallet →
                        </Link>
                      </div>
                    ) : (
                      <span className="cx-hint">
                        Reserves up to {formatCurrency(quoteState.data.total_inr, 'INR')} in your wallet. Unused balance is released when stopped or terminated.
                      </span>
                    )}
                  </>
                ) : (
                  <span className="cx-hint">
                    {quoteState.loading
                      ? 'Checking available wallet balance…'
                      : 'Paid via prepaid wallet reservation. Wallet balance is verified on confirmation.'}
                  </span>
                )}
              </div>
            </div>
          </div>
        </form>
      </Dialog>

      {/* Deployment Details Dialog */}
      <Dialog
        open={selectedDeployment !== null}
        title={selectedDeployment?.name || 'Deployment Details'}
        description="Endpoint connectivity, lifecycle timestamps, and deployment history."
        size="wide"
        onClose={() => setSelectedDeployment(null)}
        footer={
          <div style={{ display: 'flex', justifyContent: 'flex-end', width: '100%' }}>
            <Button variant="secondary" onClick={() => setSelectedDeployment(null)}>
              Close
            </Button>
          </div>
        }
      >
        {selectedDeployment ? (
          <div className="cx-deploy-details-content">
            {selectedDeployment.errorMessage ? (
              <Notice tone="danger" icon={<X size={16} />}>
                {selectedDeployment.errorMessage}
              </Notice>
            ) : null}

            <section className="cx-deploy-history cx-deploy-history--top" aria-label="Deployment History">
              <div className="cx-deploy-history-head">
                <div>
                  <h3 className="cx-deploy-history-title">Deployment History</h3>
                  <p className="cx-hint">Chronological lifecycle events · Date & Time in Asia/Kolkata (IST)</p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setEventsRefreshTick((t) => t + 1)}
                  disabled={eventsState.loading}
                  aria-label="Refresh deployment history"
                >
                  <RefreshCw size={13} className={eventsState.loading ? 'cx-spin' : ''} style={{ marginRight: 5 }} />
                  Refresh
                </Button>
              </div>

              {eventsState.loading && eventsState.items.length === 0 ? (
                <p className="cx-hint">Loading deployment history…</p>
              ) : eventsState.error && eventsState.items.length === 0 ? (
                <p className="cx-hint" role="alert">{eventsState.error}</p>
              ) : eventsState.items.length === 0 ? (
                <p className="cx-hint">No lifecycle events recorded for this deployment yet.</p>
              ) : (
                <ol className="cx-deploy-history-list">
                  {eventsState.items.map((ev) => (
                    <li key={ev.id} className="cx-deploy-history-item">
                      <div className="cx-deploy-history-body">
                        <div className="cx-deploy-history-badges">
                          <span className="cx-deploy-history-event-label">
                            {EVENT_LABEL[ev.event_type] ?? `Deployment ${humaniseCode(ev.event_type)}`}
                          </span>
                          <StatusPill tone={EVENT_TONE[ev.event_type] ?? 'neutral'}>
                            {humaniseCode(ev.event_type)}
                          </StatusPill>
                          {ev.previous_status && ev.previous_status !== ev.new_status ? (
                            <span className="cx-mono cx-muted cx-deploy-history-transition">
                              {humaniseCode(ev.previous_status)} → {humaniseCode(ev.new_status)}
                            </span>
                          ) : null}
                          {ev.provider_id ? (
                            <span className="cx-mono cx-muted cx-deploy-history-provider">{ev.provider_id}</span>
                          ) : null}
                        </div>
                        <div className="cx-mono cx-deploy-history-timestamp">
                          <Clock size={12} aria-hidden="true" />
                          <span>{formatDeploymentTimestamp(ev.created_at)}</span>
                        </div>
                        {ev.message ? <p className="cx-deploy-history-msg">{ev.message}</p> : null}
                      </div>
                    </li>
                  ))}
                </ol>
              )}

              {eventsState.hasMore ? (
                <div className="cx-deploy-history-more">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={loadOlderEvents}
                    disabled={eventsState.loadingMore}
                  >
                    {eventsState.loadingMore ? 'Loading…' : 'Load older events'}
                  </Button>
                </div>
              ) : null}
            </section>

            <dl className="cx-deploy-details-dl">
              <div>
                <dt>DEPLOYMENT ID</dt>
                <dd className="cx-deploy-details-copy-row">
                  <span className="cx-mono">{selectedDeployment.id}</span>
                  <button
                    type="button"
                    className="cx-iconbtn-sm"
                    onClick={() => copyToClipboard(selectedDeployment.id, 'id')}
                    title="Copy ID"
                    aria-label="Copy deployment ID"
                  >
                    {copiedText === 'id' ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                </dd>
              </div>

              <div>
                <dt>ENDPOINT URL</dt>
                <dd className="cx-deploy-details-copy-row">
                  {endpointUrl ? (
                    <>
                      <span className="cx-mono">{endpointUrl}</span>
                      <button
                        type="button"
                        className="cx-iconbtn-sm"
                        onClick={() => copyToClipboard(endpointUrl, 'url')}
                        title="Copy URL"
                        aria-label="Copy endpoint URL"
                      >
                        {copiedText === 'url' ? <Check size={13} /> : <Copy size={13} />}
                      </button>
                    </>
                  ) : (
                    <span className="cx-muted">Not available yet</span>
                  )}
                </dd>
              </div>

              <div>
                <dt>SSH ACCESS</dt>
                <dd className="cx-deploy-details-copy-row">
                  {selectedDeployment.ssh ? (
                    <>
                      <span className="cx-mono">{selectedDeployment.ssh.command}</span>
                      <button
                        type="button"
                        className="cx-iconbtn-sm"
                        onClick={() => copyToClipboard(selectedDeployment.ssh!.command, 'ssh')}
                        title="Copy SSH command"
                        aria-label="Copy SSH command"
                      >
                        {copiedText === 'ssh' ? <Check size={13} /> : <Copy size={13} />}
                      </button>
                    </>
                  ) : (
                    <span className="cx-muted">Available while the instance is running</span>
                  )}
                </dd>
              </div>

              <div>
                <dt>MODEL</dt>
                <dd>{selectedDeployment.model || '—'}</dd>
              </div>

              <div>
                <dt>GPU ACCELERATOR</dt>
                <dd>{selectedDeployment.gpu || '—'}</dd>
              </div>

              <div>
                <dt>PROVIDER · REGION</dt>
                <dd>
                  {selectedDeployment.providerId || '—'} · {selectedDeployment.region || '—'}
                </dd>
              </div>

              {selectedDeployment.providerInstanceId ? (
                <div>
                  <dt>INSTANCE ID</dt>
                  <dd className="cx-mono">{selectedDeployment.providerInstanceId}</dd>
                </div>
              ) : null}

              <div>
                <dt>STATUS</dt>
                <dd>
                  <StatusPill
                    tone={
                      (selectedDeployment.recordedStatus ?? '').toLowerCase() === 'running'
                        ? 'success'
                        : (selectedDeployment.recordedStatus ?? '').toLowerCase() === 'provisioning'
                          ? 'warning'
                          : 'neutral'
                    }
                    dot={(selectedDeployment.recordedStatus ?? '').toLowerCase() === 'running' || (selectedDeployment.recordedStatus ?? '').toLowerCase() === 'provisioning'}
                  >
                    {humaniseCode(selectedDeployment.recordedStatus || 'Unknown')}
                  </StatusPill>
                </dd>
              </div>

              <div>
                <dt>HOURLY RATE</dt>
                <dd className="cx-mono">
                  {selectedDeployment.hourlyRate !== null && selectedDeployment.currency
                    ? `${formatCurrency(selectedDeployment.hourlyRate, selectedDeployment.currency).replace(/\.00$/, '')}/hr`
                    : 'Unpriced'}
                </dd>
              </div>

              <div>
                <dt>CREATED AT</dt>
                <dd>{formatDeploymentTimestamp(selectedDeployment.createdAt)}</dd>
              </div>

              {selectedDeployment.durationHours ? (
                <div>
                  <dt>RESERVED DURATION</dt>
                  <dd className="cx-mono">
                    {selectedDeployment.durationHours} Hours
                    {selectedDeployment.billingMode === 'prepaid_hold' ? ' (Prepaid Wallet Hold)' : ''}
                  </dd>
                </div>
              ) : null}

              {selectedDeployment.reservedUntil ? (
                <div>
                  <dt>RESERVED UNTIL</dt>
                  <dd>{formatDeploymentTimestamp(selectedDeployment.reservedUntil)}</dd>
                </div>
              ) : null}

              {selectedDeployment.couponCode ? (
                <div>
                  <dt>APPLIED COUPON</dt>
                  <dd className="cx-mono">
                    <Tag size={12} style={{ marginRight: 5, verticalAlign: 'middle' }} />
                    {selectedDeployment.couponCode}
                  </dd>
                </div>
              ) : null}

              {selectedDeployment.startedAt ? (
                <div>
                  <dt>STARTED AT</dt>
                  <dd>{formatDeploymentTimestamp(selectedDeployment.startedAt)}</dd>
                </div>
              ) : null}

              {selectedDeployment.stoppedAt ? (
                <div>
                  <dt>STOPPED AT</dt>
                  <dd>{formatDeploymentTimestamp(selectedDeployment.stoppedAt)}</dd>
                </div>
              ) : null}
            </dl>

            {endpointUrl ? (
              <div className="cx-deploy-quickstart">
                <div className="cx-deploy-quickstart-header">
                  <span className="cx-label">QUICK START (cURL)</span>
                  <button
                    type="button"
                    className="cx-iconbtn-sm"
                    onClick={() =>
                      copyToClipboard(
                        `curl -X POST "${endpointUrl}/chat/completions" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model": "${selectedDeployment.model || 'default'}", "messages": [{"role": "user", "content": "Hello!"}]}'`,
                        'curl',
                      )
                    }
                    title="Copy cURL command"
                    aria-label="Copy cURL command"
                  >
                    {copiedText === 'curl' ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                </div>
                <pre className="cx-deploy-curl-code">
{`curl -X POST "${endpointUrl}/chat/completions" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "${selectedDeployment.model || 'default'}", "messages": [{"role": "user", "content": "Hello!"}]}'`}
                </pre>
              </div>
            ) : null}
          </div>
        ) : null}
      </Dialog>

      {/* Confirmation Dialog for Terminate */}
      <ConfirmDialog
        open={terminateTarget !== null}
        title={`Terminate deployment "${terminateTarget?.name ?? 'deployment'}"?`}
        description="This permanently shuts down the GPU instance and releases allocated GPU resources at the provider. Your deployment record and history remain preserved, and active hourly spend stops."
        confirmLabel="Terminate deployment"
        onConfirm={() => terminateTarget && handleAction(terminateTarget, 'terminate')}
        onCancel={closeTerminateDialog}
        danger
        busy={Boolean(terminateTarget && busyId === terminateTarget.id)}
        error={terminateError}
      />
    </>
  )
}
