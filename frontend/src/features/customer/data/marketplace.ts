/**
 * GPU marketplace view models, built only from the customer's workspace records
 * (`gpu_providers`, `gpu_listings`, `saved_gpu_listings`).
 *
 * Nothing is invented: providers, specs, prices and quantities are shown exactly as recorded.
 * Specs (`vram`, `bandwidth`, `tflops`) are free text in the database, so they are displayed
 * verbatim without assuming units. There are no ratings, scores or availability estimates.
 */
import { formatCurrency, toFiniteNumber } from './selectors'
import type { GpuDeployment, GpuOffering, GpuProviderStatus } from './serviceClients'
import type { CustomerWorkspace, Deployment } from './types'

export interface ListingView {
  id: string
  offerId?: string | null
  gpuId?: string | null
  name: string
  gpuModel: string
  providerId: string | null
  providerName: string | null
  region: string | null
  vram: string | null
  architecture: string | null
  bandwidth: string | null
  tflops: string | null
  quantity: number | null
  hourlyPrice: number | null
  currency: string | null
  status: 'Available' | 'Paused' | 'Maintenance' | string
  dataSource?: string | null
  isLiveOffering?: boolean
  hasDbListing?: boolean
  deployDisabled?: boolean
  unavailableReason?: string | null
  isSample?: boolean
  saved: boolean
  savedAt: string | null
}

export type ListingSort = 'price-asc' | 'price-desc' | 'name' | 'quantity-desc' | 'vram-desc'

export type GpuArchOrStatusFilter = 'all' | 'ada' | 'hopper' | 'available' | 'paused'

/** Clearly identified development-only sovereign GPU capacity sample dataset */
export const SAMPLE_GPU_LISTINGS: ListingView[] = [
  {
    id: 'sample-gpu-101',
    name: 'NVIDIA L40S',
    gpuModel: 'NVIDIA L40S',
    providerId: 'provider-yotta',
    providerName: 'Yotta NM1 (Mumbai)',
    region: 'Mumbai, IN',
    vram: '48 GB',
    architecture: 'Ada Lovelace',
    bandwidth: '864 GB/s',
    tflops: '91.6 TFLOPS',
    quantity: 8,
    hourlyPrice: 100,
    currency: 'INR',
    status: 'Available',
    isSample: true,
    saved: false,
    savedAt: null,
  },
  {
    id: 'sample-gpu-102',
    name: 'NVIDIA L4',
    gpuModel: 'NVIDIA L4',
    providerId: 'provider-ctrls',
    providerName: 'CtrlS (Hyderabad)',
    region: 'Hyderabad, IN',
    vram: '24 GB',
    architecture: 'Ada Lovelace',
    bandwidth: '300 GB/s',
    tflops: '30.3 TFLOPS',
    quantity: 16,
    hourlyPrice: 60,
    currency: 'INR',
    status: 'Available',
    isSample: true,
    saved: false,
    savedAt: null,
  },
  {
    id: 'sample-gpu-103',
    name: 'NVIDIA A100',
    gpuModel: 'NVIDIA A100',
    providerId: 'provider-sify',
    providerName: 'Sify Infinit (Chennai)',
    region: 'Chennai, IN',
    vram: '80 GB',
    architecture: 'Ampere',
    bandwidth: '2039 GB/s',
    tflops: '77.9 TFLOPS',
    quantity: 4,
    hourlyPrice: 210,
    currency: 'INR',
    status: 'Paused',
    isSample: true,
    saved: false,
    savedAt: null,
  },
  {
    id: 'sample-gpu-104',
    name: 'NVIDIA H100 SXM5',
    gpuModel: 'NVIDIA H100 SXM5',
    providerId: 'provider-yotta',
    providerName: 'Yotta NM1 (Mumbai)',
    region: 'Mumbai, IN',
    vram: '80 GB',
    architecture: 'Hopper',
    bandwidth: '3350 GB/s',
    tflops: '134.0 TFLOPS',
    quantity: 8,
    hourlyPrice: 275,
    currency: 'INR',
    status: 'Available',
    isSample: true,
    saved: false,
    savedAt: null,
  },
  {
    id: 'sample-gpu-105',
    name: 'NVIDIA H200',
    gpuModel: 'NVIDIA H200',
    providerId: 'provider-e2e',
    providerName: 'E2E Cloud (Noida/Delhi)',
    region: 'Delhi, IN',
    vram: '141 GB',
    architecture: 'Hopper',
    bandwidth: '4800 GB/s',
    tflops: '140.0 TFLOPS',
    quantity: 2,
    hourlyPrice: 340,
    currency: 'INR',
    status: 'Maintenance',
    isSample: true,
    saved: false,
    savedAt: null,
  },
]

/**
 * Browser-local favourites for the development SAMPLE listings only (shown when the live catalogue is
 * empty). Real listings are saved through the customer API (`saved_gpu_listings`) and never read from here.
 */
export const WISHLIST_STORAGE_KEY = 'inferxe_demo_wishlist_v1'
/** Sample ids a demo can preload explicitly; nothing is pre-favourited by default. */
export const DEFAULT_WISHLIST_IDS = ['sample-gpu-101', 'sample-gpu-104']

export function getLocalWishlistIds(): string[] {
  try {
    const raw = localStorage.getItem(WISHLIST_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

export function setLocalWishlistIds(ids: string[]): void {
  try {
    localStorage.setItem(WISHLIST_STORAGE_KEY, JSON.stringify(ids))
    window.dispatchEvent(new CustomEvent('inferxe_wishlist_change'))
  } catch {}
}

export function toggleLocalWishlistId(id: string): boolean {
  const current = getLocalWishlistIds()
  const exists = current.includes(id)
  const next = exists ? current.filter((item) => item !== id) : [...current, id]
  setLocalWishlistIds(next)
  return !exists
}

const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null
  const s = String(value).trim()
  return s ? s : null
}

export function selectListings(ws: CustomerWorkspace): ListingView[] {
  const providers = new Map((ws.gpu_providers ?? []).map((p) => [p.id, p]))
  const saved = new Map((ws.saved_gpu_listings ?? []).map((s) => [s.listing_id, s]))
  return (ws.gpu_listings ?? []).map((l): ListingView => {
    const provider = l.provider_id ? providers.get(l.provider_id) : undefined
    const quantity = toFiniteNumber(l.quantity)
    return {
      id: l.id,
      offerId: text((l as any).offer_id) ?? undefined,
      gpuId: text((l as any).gpu_id) ?? undefined,
      name: text(l.name) ?? text(l.gpu_model) ?? 'GPU listing',
      gpuModel: text(l.gpu_model) ?? text(l.name) ?? 'GPU',
      providerId: l.provider_id ?? null,
      providerName: provider ? text(provider.name) : null,
      region: text(l.region) ?? (provider ? text(provider.region) : null),
      vram: text(l.vram),
      architecture: text(l.architecture),
      bandwidth: text(l.bandwidth),
      tflops: text(l.tflops),
      quantity: quantity === null ? null : Math.max(0, Math.trunc(quantity)),
      hourlyPrice: toFiniteNumber(l.hourly_price),
      currency: text(l.currency),
      status: (text((l as any).status) as any) ?? (quantity && quantity > 0 ? 'Available' : 'Paused'),
      isSample: false,
      saved: saved.has(l.id),
      savedAt: saved.get(l.id)?.created_at ?? null,
    }
  })
}

/** Saved listings that are no longer in the available listings (so they can only be removed). */
export function selectUnavailableSaved(ws: CustomerWorkspace): Array<{ listingId: string; savedAt: string | null }> {
  const available = new Set(ws.gpu_listings.map((l) => l.id))
  return ws.saved_gpu_listings
    .filter((s) => !available.has(s.listing_id))
    .map((s) => ({ listingId: s.listing_id, savedAt: s.created_at }))
}

/* ── Deployment records (read-only) ── */

export interface DeploymentView {
  id: string
  name: string
  model: string | null
  gpu: string | null
  region: string | null
  /** The status value stored on the record. */
  recordedStatus: string | null
  /** Recorded hourly rate — only when its currency is also recorded (otherwise both are null). */
  hourlyRate: number | null
  currency: string | null
  createdAt: string | null
  startedAt?: string | null
  stoppedAt?: string | null
  /** Set only for deployments launched through the GPU provider API (see toDeploymentView). */
  providerId?: string | null
  providerInstanceId?: string | null
  endpointUrl?: string | null
  ssh?: GpuDeployment['ssh']
  errorMessage?: string | null
  durationHours?: number | null
  reservedUntil?: string | null
  walletReservationId?: string | null
  orderId?: string | null
  couponCode?: string | null
  billingMode?: string | null
}

/** A deployment from the GPU provider API (`/api/v1/gpu/deployments`). */
export function toDeploymentView(d: GpuDeployment): DeploymentView {
  return {
    id: d.id,
    name: d.name,
    model: d.model_name || null,
    gpu: d.gpu_model || null,
    region: d.region,
    recordedStatus: d.status,
    hourlyRate: d.hourly_rate,
    currency: d.currency,
    createdAt: d.created_at,
    startedAt: d.started_at,
    stoppedAt: d.stopped_at,
    providerId: d.provider_id,
    providerInstanceId: d.provider_instance_id,
    endpointUrl: d.endpoint_url,
    ssh: d.ssh,
    errorMessage: d.error_message,
    durationHours: d.duration_hours ?? null,
    reservedUntil: d.reserved_until ?? null,
    walletReservationId: d.wallet_reservation_id ?? null,
    orderId: d.order_id ?? null,
    couponCode: d.coupon_code ?? null,
    billingMode: d.billing_mode ?? null,
  }
}

/**
 * Deployment records exactly as stored. A rate is shown only together with its recorded currency.
 * Endpoint URLs, metadata and identifiers are intentionally left out.
 */
export function selectDeployments(ws: CustomerWorkspace): DeploymentView[] {
  return ws.deployments
    .map((d): DeploymentView => {
      const rate = toFiniteNumber(d.hourly_rate)
      const currency = text(d.currency ?? null)?.toUpperCase() ?? null
      const priced = rate !== null && rate >= 0 && !!currency && /^[A-Z]{3}$/.test(currency)
      return {
        id: d.id,
        name: text(d.name) ?? 'Untitled deployment',
        model: text(d.model_name),
        gpu: text(d.gpu_model),
        region: text(d.region),
        recordedStatus: text(d.status),
        hourlyRate: priced ? rate : null,
        currency: priced ? currency : null,
        createdAt: d.created_at ?? null,
        startedAt: d.started_at ?? null,
        stoppedAt: d.stopped_at ?? null,
      }
    })
    .sort((a, b) => (Date.parse(b.createdAt ?? '') || 0) - (Date.parse(a.createdAt ?? '') || 0))
}

export function filterDeployments(
  deployments: DeploymentView[],
  query: string,
  statusFilter: string,
): DeploymentView[] {
  const q = query.trim().toLowerCase()
  return deployments.filter((d) => {
    if (statusFilter !== 'all') {
      const s = (d.recordedStatus ?? '').toLowerCase()
      if (statusFilter === 'running' && s !== 'running') return false
      if (statusFilter === 'provisioning' && s !== 'provisioning') return false
      if (statusFilter === 'stopped' && s !== 'stopped' && s !== 'terminated' && s !== 'failed') return false
    }
    if (!q) return true
    return [d.name, d.model, d.gpu, d.region, d.id].some((v) => (v ?? '').toLowerCase().includes(q))
  })
}

export interface Burn {
  /** Sum of recorded rates of running deployments priced in `currency`, or null when none are. */
  perHour: number | null
  /** Running deployments that have no rate in `currency` (not counted in perHour). */
  unpriced: number
}

/** Hourly burn of deployments recorded as running, in one currency only (currencies are never mixed). */
export function selectBurn(deployments: DeploymentView[], currency: string): Burn {
  const running = deployments.filter((d) => (d.recordedStatus ?? '').toLowerCase() === 'running')
  const priced = running.filter((d) => d.hourlyRate !== null && d.currency === currency)
  return {
    perHour: priced.length ? priced.reduce((sum, d) => sum + d.hourlyRate!, 0) : null,
    unpriced: running.length - priced.length,
  }
}

const GPU_NOISE_TOKENS = new Set([
  'nvidia',
  'geforce',
  'tesla',
  'quadro',
  'tensor',
  'core',
  'pcie',
  'sxm',
  'sxm4',
  'sxm5',
  'nvl',
  'vgpu',
  'gpu',
])

function extractGpuSignature(raw: string, explicitVramGb?: number | null): { core: string[]; vramGb: number | null } {
  const cleaned = raw.trim().toLowerCase().replace(/[_/()-]+/g, ' ')
  let vramGb: number | null = typeof explicitVramGb === 'number' && explicitVramGb > 0 ? explicitVramGb : null
  const tokens: string[] = []
  for (const part of cleaned.split(/\s+/)) {
    if (!part) continue
    const vramMatch = part.match(/^(\d+)gb$/)
    if (vramMatch) {
      if (vramGb === null) vramGb = Number(vramMatch[1])
      continue
    }
    if (GPU_NOISE_TOKENS.has(part)) continue
    tokens.push(part)
  }
  return { core: tokens, vramGb }
}

function normalizeProviderHint(raw: string | null | undefined): string {
  const clean = (raw ?? '').trim().toLowerCase()
  if (!clean) return ''
  return clean.replace(/^(?:prov_|provider-)/, '')
}

export interface GpuOfferMatchCriteria {
  offerId?: string | null
  gpu?: string | null
  gpuId?: string | null
  vramGb?: number | null
  provider?: string | null
  region?: string | null
}

function parseVramGb(raw: string | number | null | undefined): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.round(raw)
  if (typeof raw === 'string') {
    const m = raw.match(/(\d+)\s*gb/i) || raw.match(/^(\d+)$/)
    if (m) return Number(m[1])
  }
  return null
}

/**
 * Match a GPU marketplace link/hint against real provider offerings without inventing fallbacks.
 * Enforces provider, region, and VRAM constraints strictly when specified so an unavailable
 * Azure A30 or Lambda A100 40GB never silently resolves to a different provider or GPU capacity.
 */
export function matchGpuOffering(offers: GpuOffering[], criteria: GpuOfferMatchCriteria): GpuOffering | undefined {
  const offerIdHint = (criteria.offerId ?? '').trim().toLowerCase()
  const gpuIdHint = (criteria.gpuId ?? '').trim().toLowerCase()
  const gpuHint = (criteria.gpu ?? '').trim().toLowerCase()
  const wantedProvider = normalizeProviderHint(criteria.provider)
  const wantedRegion = (criteria.region ?? '').trim().toLowerCase()
  const explicitVram = typeof criteria.vramGb === 'number' && criteria.vramGb > 0 ? criteria.vramGb : null

  if (offerIdHint) {
    const exactOffer = offers.find((o) => {
      const candidateId = (o.offer_id ?? `${o.provider_id}:${o.gpu_id}:${o.region}:${o.pricing_type}`).trim().toLowerCase()
      if (candidateId !== offerIdHint) return false
      if (wantedProvider && normalizeProviderHint(o.provider_id) !== wantedProvider) return false
      if (wantedRegion && o.region.trim().toLowerCase() !== wantedRegion) return false
      if (explicitVram !== null && o.vram_gb !== explicitVram) return false
      return true
    })
    if (exactOffer) return exactOffer
  }

  if (!gpuIdHint && !gpuHint) return undefined
  const querySig = extractGpuSignature(gpuHint || gpuIdHint, explicitVram)

  const scored: Array<{ offer: GpuOffering; score: number }> = []
  for (const offer of offers) {
    const oProvider = normalizeProviderHint(offer.provider_id)
    if (wantedProvider && oProvider !== wantedProvider) continue
    if (wantedRegion && offer.region.trim().toLowerCase() !== wantedRegion) continue

    const oId = offer.gpu_id.trim().toLowerCase()
    const oName = offer.name.trim().toLowerCase()
    const offerSig = extractGpuSignature(`${offer.name} ${offer.gpu_id}`, offer.vram_gb)

    if (querySig.vramGb !== null && offerSig.vramGb !== null && querySig.vramGb !== offerSig.vramGb) {
      continue
    }

    let baseScore = 0
    if (gpuIdHint && oId === gpuIdHint) {
      baseScore = 100
    } else if (gpuHint && oId === gpuHint) {
      baseScore = 95
    } else if (gpuHint && oName === gpuHint) {
      baseScore = 90
    } else if (querySig.core.length > 0 && offerSig.core.length > 0) {
      const qCompact = querySig.core.join('')
      const oNameSig = extractGpuSignature(offer.name, offer.vram_gb)
      const oCompact = oNameSig.core.join('')
      const tokensEqual =
        querySig.core.length === oNameSig.core.length &&
        querySig.core.every((tok) => oNameSig.core.includes(tok))
      if (tokensEqual || qCompact === oCompact) {
        baseScore = 80
      } else if (gpuHint && oName.includes(gpuHint)) {
        baseScore = 60
      }
    }

    if (baseScore === 0) continue
    scored.push({ offer, score: baseScore })
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const priceA = typeof a.offer.hourly_price_inr === 'number' ? a.offer.hourly_price_inr : Number.MAX_SAFE_INTEGER
    const priceB = typeof b.offer.hourly_price_inr === 'number' ? b.offer.hourly_price_inr : Number.MAX_SAFE_INTEGER
    return priceA - priceB
  })

  return scored[0]?.offer
}

export function explainUnavailableOffer(
  criteria: GpuOfferMatchCriteria,
  allOfferings: GpuOffering[],
  providers: GpuProviderStatus[],
): string {
  const gpuLabel = (criteria.gpu || criteria.gpuId || 'Selected GPU').trim()
  const unavailableMatch = matchGpuOffering(allOfferings, criteria)
  const adminReason = unavailableMatch ? adminCapacityReason(unavailableMatch) : null
  if (unavailableMatch && adminReason) {
    return `${unavailableMatch.name} on ${unavailableMatch.provider_name || unavailableMatch.provider_id} (${unavailableMatch.region}): ${adminReason}. It cannot be deployed right now.`
  }
  if (unavailableMatch && (!unavailableMatch.is_available || unavailableMatch.available_quantity <= 0)) {
    return `Provider ${unavailableMatch.provider_name || unavailableMatch.provider_id} (${unavailableMatch.region}) currently has 0 available units for ${unavailableMatch.name}.`
  }

  const wantedProvider = normalizeProviderHint(criteria.provider)
  if (wantedProvider && providers.length > 0) {
    const prov = providers.find((p) => normalizeProviderHint(p.provider_id) === wantedProvider)
    if (!prov) {
      const configuredNames = providers.map((p) => `${p.provider_id} (${p.status})`).join(', ')
      return `Provider '${criteria.provider}' has no active backend adapter/integration in /api/v1/gpu/providers. Registered providers: ${configuredNames || 'none'}.`
    }
    if (!prov.enabled || !prov.configured) {
      return `Provider '${prov.display_name}' (${prov.provider_id}) cannot fulfill deployments (${prov.status}): ${prov.message || 'Provider is disabled or missing credentials.'}`
    }
  }

  if (wantedProvider || criteria.region) {
    const details = [criteria.provider, criteria.region].filter(Boolean).join(' · ')
    return `${gpuLabel} is not offered in the active provider inventory for ${details}.`
  }

  return `${gpuLabel} is not available right now.`
}

/** Customer-facing reason for an administrator's capacity block, or null when the offer is not blocked. */
export function adminCapacityReason(o: Pick<GpuOffering, 'admin_capacity_status'>): string | null {
  if (o.admin_capacity_status === 'maintenance') return 'Under maintenance'
  if (o.admin_capacity_status === 'paused') return 'Paused by admin'
  return null
}

export function canonicalOfferId(o: GpuOffering): string {
  return o.offer_id || `${o.provider_id}:${o.gpu_id}:${o.region}:${o.pricing_type}`
}

export function offeringToListingView(
  o: GpuOffering,
  opts?: { dbListingId?: string; saved?: boolean; savedAt?: string | null },
): ListingView {
  const offerId = canonicalOfferId(o)
  const adminReason = adminCapacityReason(o)
  const inStock = Boolean(o.is_available && o.available_quantity > 0) && !adminReason
  const useInr = typeof o.hourly_price_inr === 'number' && Number.isFinite(o.hourly_price_inr)
  const hourlyPrice = useInr
    ? o.hourly_price_inr
    : typeof o.original_price === 'number' && Number.isFinite(o.original_price)
      ? o.original_price
      : typeof o.hourly_price_usd === 'number' && Number.isFinite(o.hourly_price_usd)
        ? o.hourly_price_usd
        : null
  const currency = useInr
    ? 'INR'
    : (o.original_currency ?? (typeof o.hourly_price_usd === 'number' ? 'USD' : null))
  return {
    id: opts?.dbListingId ?? offerId,
    offerId,
    gpuId: o.gpu_id,
    name: o.name,
    gpuModel: o.name,
    providerId: o.provider_id,
    providerName: o.provider_name ?? o.provider_id,
    region: o.region,
    vram: o.vram_gb ? `${o.vram_gb} GB` : null,
    architecture: o.architecture ?? null,
    bandwidth: typeof o.memory_bandwidth_gbps === 'number' ? `${o.memory_bandwidth_gbps} GB/s` : null,
    tflops:
      typeof o.tensor_tflops_fp16 === 'number'
        ? `${o.tensor_tflops_fp16} TFLOPS`
        : typeof o.tensor_tflops_fp8 === 'number'
          ? `${o.tensor_tflops_fp8} TFLOPS`
          : null,
    quantity: Math.max(0, Math.trunc(o.available_quantity ?? 0)),
    hourlyPrice,
    currency,
    status: inStock ? 'Available' : o.admin_capacity_status === 'maintenance' ? 'Maintenance' : 'Paused',
    dataSource: o.data_source ?? 'provider',
    isLiveOffering: true,
    hasDbListing: Boolean(opts?.dbListingId),
    deployDisabled: !inStock,
    unavailableReason: inStock ? null : adminReason ? `${adminReason}.` : `0 units currently available on ${o.provider_name ?? o.provider_id} (${o.region}).`,
    isSample: false,
    saved: Boolean(opts?.saved),
    savedAt: opts?.savedAt ?? null,
  }
}

export function reconcileMarketplaceListings(
  dbListings: ListingView[],
  offerings: GpuOffering[],
  providers: GpuProviderStatus[],
  savedLocalIds: string[] = [],
): ListingView[] {
  const savedLocalSet = new Set(savedLocalIds)
  const matchedOfferIds = new Set<string>()
  const reconciledDb: ListingView[] = []

  for (const row of dbListings) {
    const criteria: GpuOfferMatchCriteria = {
      offerId: row.offerId,
      gpu: row.gpuModel,
      gpuId: row.gpuId,
      vramGb: parseVramGb(row.vram),
      provider: row.providerId,
      region: row.region,
    }
    const availableOffer = matchGpuOffering(
      offerings.filter((o) => o.is_available && o.available_quantity > 0),
      criteria,
    )
    if (availableOffer) {
      const offerId = canonicalOfferId(availableOffer)
      matchedOfferIds.add(offerId)
      const view = offeringToListingView(availableOffer, {
        dbListingId: row.id,
        saved: row.saved,
        savedAt: row.savedAt,
      })
      reconciledDb.push(view)
    } else {
      const reason = explainUnavailableOffer(criteria, offerings, providers)
      reconciledDb.push({
        ...row,
        hasDbListing: true,
        deployDisabled: true,
        unavailableReason: reason,
      })
    }
  }

  const extraLive = offerings
    .filter((o) => !matchedOfferIds.has(canonicalOfferId(o)))
    .map((o) => {
      const id = canonicalOfferId(o)
      return offeringToListingView(o, {
        saved: savedLocalSet.has(id),
      })
    })

  return [...reconciledDb, ...extraLive]
}

export function formatOfferHourlyRate(offer: GpuOffering | null | undefined): string {
  if (!offer) return '—'
  if (typeof offer.hourly_price_inr === 'number' && Number.isFinite(offer.hourly_price_inr)) {
    return `${formatCurrency(offer.hourly_price_inr, 'INR').replace(/\.00$/, '')}/hr`
  }
  if (typeof offer.original_price === 'number' && Number.isFinite(offer.original_price) && offer.original_currency) {
    return `${formatCurrency(offer.original_price, offer.original_currency).replace(/\.00$/, '')}/hr`
  }
  if (typeof offer.hourly_price_usd === 'number' && Number.isFinite(offer.hourly_price_usd)) {
    return `${formatCurrency(offer.hourly_price_usd, 'USD').replace(/\.00$/, '')}/hr`
  }
  return 'Unpriced'
}

export interface ListingFilters {
  query: string
  providerId: string
  region: string
  archOrStatus?: GpuArchOrStatusFilter
  savedOnly: boolean
}

export function filterListings(listings: ListingView[], f: ListingFilters): ListingView[] {
  const q = f.query.trim().toLowerCase()
  return listings.filter((l) => {
    if (f.providerId && l.providerId !== f.providerId) return false
    if (f.region && l.region !== f.region) return false
    if (f.savedOnly && !l.saved) return false
    if (f.archOrStatus && f.archOrStatus !== 'all') {
      if (f.archOrStatus === 'ada') {
        const arch = (l.architecture ?? '').toLowerCase()
        const model = (l.gpuModel ?? '').toLowerCase()
        if (!arch.includes('ada') && !arch.includes('lovelace') && !model.includes('l4')) return false
      } else if (f.archOrStatus === 'hopper') {
        const arch = (l.architecture ?? '').toLowerCase()
        const model = (l.gpuModel ?? '').toLowerCase()
        if (!arch.includes('hopper') && !model.includes('h100') && !model.includes('h200')) return false
      } else if (f.archOrStatus === 'available') {
        if ((l.status ?? '').toLowerCase() !== 'available') return false
      } else if (f.archOrStatus === 'paused') {
        if ((l.status ?? '').toLowerCase() !== 'paused') return false
      }
    }
    if (!q) return true
    return [l.name, l.gpuModel, l.providerName, l.region, l.architecture, l.status].some((v) => (v ?? '').toLowerCase().includes(q))
  })
}

export function sortListings(listings: ListingView[], sort: ListingSort): ListingView[] {
  const byName = (a: ListingView, b: ListingView) => a.gpuModel.localeCompare(b.gpuModel) || a.name.localeCompare(b.name)
  const sorted = [...listings]
  switch (sort) {
    case 'price-asc':
      return sorted.sort((a, b) => (a.hourlyPrice ?? Infinity) - (b.hourlyPrice ?? Infinity) || byName(a, b))
    case 'price-desc':
      // listings without a price always sort last
      return sorted.sort((a, b) => (b.hourlyPrice ?? -Infinity) - (a.hourlyPrice ?? -Infinity) || byName(a, b))
    case 'quantity-desc':
      return sorted.sort((a, b) => (b.quantity ?? -1) - (a.quantity ?? -1) || byName(a, b))
    case 'vram-desc': {
      const parseVram = (v: string | null) => {
        if (!v) return -1
        const m = v.match(/(\d+(?:\.\d+)?)/)
        return m ? parseFloat(m[1]) : -1
      }
      return sorted.sort((a, b) => parseVram(b.vram) - parseVram(a.vram) || byName(a, b))
    }
    default:
      return sorted.sort(byName)
  }
}

/** Distinct, sorted values for the filter dropdowns. */
export function selectFilterOptions(listings: ListingView[]): { providers: Array<{ id: string; name: string }>; regions: string[] } {
  const providers = new Map<string, string>()
  const regions = new Set<string>()
  for (const l of listings) {
    if (l.providerId && l.providerName) providers.set(l.providerId, l.providerName)
    if (l.region) regions.add(l.region)
  }
  return {
    providers: [...providers.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
    regions: [...regions].sort((a, b) => a.localeCompare(b)),
  }
}

/* ── Orders & Purchase History ── */

export type OrderStatus = 'running' | 'completed' | 'cancelled' | 'archived'

export interface OrderView {
  id: string
  orderNumber: string
  workload: string
  hardware: string
  workloadHardware: string
  datacenterFacility: string
  orderDate: string
  orderDateIso: string
  duration: string
  durationMinutes: number
  estimatedCost: string
  estimatedCostNum: number
  actualCost: string
  actualCostNum: number
  currency: string
  status: OrderStatus
  deploymentId: string | null
  /** Linked to a deployment: the deployment service owns its status and settlement; it is never cancelled from Orders. */
  deploymentManaged: boolean
  /** Completed because the deployment's reserved time ran out (shown as "Ended"). */
  ended: boolean
  details: Record<string, any>
  createdAt: string | null
  updatedAt: string | null
}

/** Whether a deployment's prepaid reservation has run out (set by the deployment reconciler, or past reserved_until). */
function deploymentReservationEnded(dep: Deployment | undefined, now: number): boolean {
  if (!dep) return false
  const meta = (dep.metadata && typeof dep.metadata === 'object' ? dep.metadata : {}) as Record<string, unknown>
  if (meta.reservation_expired === true) return true
  // reserved_until is a column once migration 038 is applied; until then it is only in metadata.
  const until = Date.parse(String((dep as { reserved_until?: unknown }).reserved_until ?? meta.reserved_until ?? ''))
  return Number.isFinite(until) && until <= now
}

function formatOrderDate(isoString: string | null | undefined): string {
  if (!isoString) return '—'
  try {
    const d = new Date(isoString)
    if (isNaN(d.getTime())) return String(isoString)
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
  } catch {
    return String(isoString)
  }
}

export function selectOrders(workspace: CustomerWorkspace | null, now: number = Date.now()): OrderView[] {
  if (!workspace || !workspace.orders) return []
  const deployments = new Map((workspace.deployments ?? []).map((d) => [d.id, d]))
  return workspace.orders.map((o) => {
    let details: Record<string, any> = {}
    if (typeof o.details === 'string') {
      try {
        details = JSON.parse(o.details)
      } catch {
        details = {}
      }
    } else if (typeof o.details === 'object' && o.details) {
      details = o.details as Record<string, any>
    }

    const orderNumber = o.order_number || (o.id ? `ORD-${o.id.slice(0, 4).toUpperCase()}` : 'ORD-0000')
    const workload = details.workload || o.item_name?.split('·')[0]?.trim() || o.item_name || 'Compute Workload'
    const hardware = details.gpu_model || o.item_name?.split('·')[1]?.trim() || 'NVIDIA GPU'
    const workloadHardware = o.item_name || `${workload} · ${hardware}`
    const datacenterFacility = o.provider_name || details.datacenter || 'Mumbai, IN'
    const orderDateIso = o.order_date || o.created_at || new Date().toISOString()
    const orderDate = formatOrderDate(orderDateIso)
    const durationMinutes = typeof o.duration_minutes === 'number' ? o.duration_minutes : 60
    const duration = details.duration || (durationMinutes >= 60 ? `${Math.round(durationMinutes / 60)} hours` : `${durationMinutes} mins`)
    const costNum = typeof o.total_cost === 'number' ? o.total_cost : parseFloat(String(o.total_cost || '0')) || 0
    const currency = o.currency || 'INR'
    const estimatedCost = details.estimated_cost || (currency === 'INR' ? `₹${costNum.toLocaleString('en-IN')}` : `$${costNum.toFixed(2)}`)
    const actualCost = details.actual_cost || estimatedCost
    const actualCostNum = details.actual_cost ? parseFloat(String(details.actual_cost).replace(/[^0-9.]/g, '')) || costNum : costNum

    const rawStatus = (o.status || '').toLowerCase().trim()
    let status: OrderStatus = 'running'
    if (rawStatus === 'completed' || rawStatus === 'success') status = 'completed'
    else if (rawStatus === 'cancelled' || rawStatus === 'failed') status = 'cancelled'
    else if (rawStatus === 'archived') status = 'archived'

    return {
      id: o.id,
      orderNumber,
      workload,
      hardware,
      workloadHardware,
      datacenterFacility,
      orderDate,
      orderDateIso,
      duration,
      durationMinutes,
      estimatedCost,
      estimatedCostNum: costNum,
      actualCost,
      actualCostNum,
      currency,
      status,
      deploymentId: o.deployment_id || null,
      deploymentManaged: Boolean(o.deployment_id),
      ended: status === 'completed' && !!o.deployment_id
        && deploymentReservationEnded(deployments.get(o.deployment_id), now),
      details,
      createdAt: o.created_at,
      updatedAt: o.updated_at,
    }
  })
}

export function filterOrders(
  orders: OrderView[],
  statusTab: 'all' | 'running' | 'completed' | 'cancelled' | 'archived',
  query?: string,
): OrderView[] {
  const q = (query || '').trim().toLowerCase()
  return orders.filter((o) => {
    if (statusTab !== 'all' && o.status !== statusTab) return false
    if (!q) return true
    return [
      o.orderNumber,
      o.workload,
      o.hardware,
      o.workloadHardware,
      o.datacenterFacility,
      o.orderDate,
      o.duration,
      o.estimatedCost,
      o.status,
    ].some((field) => (field || '').toLowerCase().includes(q))
  })
}

export function getOrderCounts(orders: OrderView[]): {
  all: number
  running: number
  completed: number
  cancelled: number
  archived: number
} {
  return {
    all: orders.length,
    running: orders.filter((o) => o.status === 'running').length,
    completed: orders.filter((o) => o.status === 'completed').length,
    cancelled: orders.filter((o) => o.status === 'cancelled').length,
    archived: orders.filter((o) => o.status === 'archived').length,
  }
}

/* GPU checkout is the Deployments page: the deployment service quotes, holds and settles; there is no separate order checkout. */

