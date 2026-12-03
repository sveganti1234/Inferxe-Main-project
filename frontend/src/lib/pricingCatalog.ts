import { INFERENCE_API_BASE } from './apiConfig'

export type AvailabilityStatus = 'available' | 'catalog' | 'unavailable'
export type PricingSort = 'price-asc' | 'price-desc'

export interface PricingBenchmark {
  modelId: string
  servingEngine: string | null
  concurrency: number | null
  ttftMs: number | null
  throughputTokensPerSec: number | null
  costPer1mTokensInr: number | null
}

export interface PricingGpuRow {
  id: string
  gpuId: string
  deployGpuId: string
  gpuName: string
  manufacturer: string | null
  architecture: string | null
  vramGb: number | null
  memoryType: string | null
  memoryBandwidthGbps: number | null
  fp16Tflops: number | null
  fp8Tflops: number | null
  formFactor: string | null
  gpuCount: number
  providerId: string
  providerName: string
  region: string | null
  sovereignIndiaHosted: boolean | null
  vcpu: number | null
  systemRamGb: number | null
  billingUnit: string | null
  hourlyPriceInr: number | null
  hourlyPriceUsd: number | null
  spotHourlyInr: number | null
  listRateInrHr: number | null
  storageInrPerGbMonth: number | null
  availabilityStatus: AvailabilityStatus
  availabilityLabel: string
  availableQuantity: number | null
  supportsNotebooks: boolean | null
  recommendedWorkloads: string | null
  priceSource: string | null
  benchmarks: PricingBenchmark[]
}

export interface PricingFilters {
  query: string
  manufacturer: string
  vram: string
  provider: string
  availability: string
}

interface RawCatalogBenchmark {
  model_id?: unknown
  serving_engine?: unknown
  concurrency?: unknown
  ttft_ms?: unknown
  throughput_tokens_per_sec?: unknown
  cost_per_1m_tokens_inr?: unknown
}

interface RawCatalogOffer {
  id?: unknown
  provider_id?: unknown
  provider_name?: unknown
  gpu_id?: unknown
  gpu_count?: unknown
  vram_gb?: unknown
  vcpu?: unknown
  system_ram_gb?: unknown
  region?: unknown
  sovereign_india_hosted?: unknown
  billing_unit?: unknown
  on_demand_hourly_inr?: unknown
  spot_hourly_inr?: unknown
  storage_inr_per_gb_month?: unknown
  price_source?: unknown
}

interface RawCatalogGpu {
  id?: unknown
  name?: unknown
  architecture?: unknown
  vram_gb?: unknown
  memory_type?: unknown
  memory_bandwidth_gbps?: unknown
  fp16_tflops?: unknown
  form_factor?: unknown
  recommended_workloads?: unknown
  list_rate_inr_hr?: unknown
  benchmarks?: RawCatalogBenchmark[]
  offers?: RawCatalogOffer[]
}

interface RawLiveOffering {
  gpu_id?: unknown
  name?: unknown
  provider_id?: unknown
  vram_gb?: unknown
  memory_bandwidth_gbps?: unknown
  architecture?: unknown
  tensor_tflops_fp16?: unknown
  tensor_tflops_fp8?: unknown
  hourly_price_inr?: unknown
  hourly_price_usd?: unknown
  pricing_type?: unknown
  region?: unknown
  available_quantity?: unknown
  is_available?: unknown
  supports_notebooks?: unknown
}

function asString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

export function deriveManufacturer(gpuName: string): string | null {
  const name = gpuName.trim()
  if (!name) return null
  if (/\b(nvidia|geforce|tesla|quadro|rtx|h100|h200|l40s?|a100|a30|a10|b200|gb200)\b/i.test(name)) {
    return 'NVIDIA'
  }
  if (/\b(amd|instinct|mi\d+|radeon)\b/i.test(name)) {
    return 'AMD'
  }
  if (/\b(intel|gaudi|xpu|arc)\b/i.test(name)) {
    return 'Intel'
  }
  return null
}

function normalizeProviderKey(providerId: string): string {
  return providerId.trim().toLowerCase().replace(/-ai$/, '')
}

function normalizeBaseGpuKey(gpuId: string): string {
  return gpuId
    .trim()
    .toLowerCase()
    .replace(/-spot$/, '')
    .replace(/-sxm\d*$/, '')
}

function formatProviderFallbackName(providerId: string, knownNames: Map<string, string>): string {
  const norm = normalizeProviderKey(providerId)
  if (knownNames.has(norm)) return knownNames.get(norm)!
  return providerId
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

function mapBenchmarks(raw: RawCatalogBenchmark[] | undefined): PricingBenchmark[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((b): PricingBenchmark | null => {
      const modelId = asString(b?.model_id)
      if (!modelId) return null
      return {
        modelId,
        servingEngine: asString(b.serving_engine),
        concurrency: asFiniteNumber(b.concurrency),
        ttftMs: asFiniteNumber(b.ttft_ms),
        throughputTokensPerSec: asFiniteNumber(b.throughput_tokens_per_sec),
        costPer1mTokensInr: asFiniteNumber(b.cost_per_1m_tokens_inr),
      }
    })
    .filter((b): b is PricingBenchmark => b !== null)
}

function resolveAvailability(isAvailable: boolean | null, availableQuantity: number | null): {
  status: AvailabilityStatus
  label: string
} {
  if (isAvailable === true && (availableQuantity === null || availableQuantity > 0)) {
    return {
      status: 'available',
      label: availableQuantity !== null ? `Available (${availableQuantity})` : 'Available',
    }
  }
  if (isAvailable === false || availableQuantity === 0) {
    return {
      status: 'unavailable',
      label: 'Unavailable',
    }
  }
  return {
    status: 'catalog',
    label: 'Rate card',
  }
}

export function buildPricingCatalogRows(
  gpus: RawCatalogGpu[],
  liveOfferings: RawLiveOffering[],
): PricingGpuRow[] {
  const knownProviderNames = new Map<string, string>()
  const rows: PricingGpuRow[] = []

  // Exclude mock adapter offerings from public pricing display.
  const realOfferings = liveOfferings.filter((o) => {
    const pid = asString(o?.provider_id)?.toLowerCase()
    return Boolean(pid && pid !== 'mock')
  })

  // Learn provider display names from catalog entries so matched live offerings use clean labels.
  for (const gpu of gpus) {
    for (const offer of gpu.offers ?? []) {
      const pid = asString(offer.provider_id)
      const pname = asString(offer.provider_name)
      if (pid && pname) {
        knownProviderNames.set(normalizeProviderKey(pid), pname)
      }
    }
  }

  // Group real live offerings by normalized (provider, base gpu).
  const onDemandLiveMap = new Map<string, RawLiveOffering>()
  const spotLiveMap = new Map<string, RawLiveOffering>()
  for (const off of realOfferings) {
    const pid = asString(off.provider_id)
    const gid = asString(off.gpu_id)
    if (!pid || !gid) continue
    const key = `${normalizeProviderKey(pid)}::${normalizeBaseGpuKey(gid)}`
    const pricingType = asString(off.pricing_type)?.toLowerCase()
    if (pricingType === 'spot' || gid.toLowerCase().endsWith('-spot')) {
      if (!spotLiveMap.has(key)) spotLiveMap.set(key, off)
    } else if (!onDemandLiveMap.has(key)) {
      onDemandLiveMap.set(key, off)
    }
  }

  const matchedLiveKeys = new Set<string>()

  for (const gpu of gpus) {
    const gpuName = asString(gpu.name)
    const gid = asString(gpu.id)
    if (!gpuName || !gid) continue

    const benchmarks = mapBenchmarks(gpu.benchmarks)
    const baseVram = asFiniteNumber(gpu.vram_gb)
    const baseBandwidth = asFiniteNumber(gpu.memory_bandwidth_gbps)
    const baseFp16 = asFiniteNumber(gpu.fp16_tflops)
    const architecture = asString(gpu.architecture)
    const memoryType = asString(gpu.memory_type)
    const formFactor = asString(gpu.form_factor)
    const recommendedWorkloads = asString(gpu.recommended_workloads)
    const listRateInrHr = asFiniteNumber(gpu.list_rate_inr_hr)

    const offers = Array.isArray(gpu.offers) ? gpu.offers : []
    for (const offer of offers) {
      const offerId = asString(offer.id)
      const providerId = asString(offer.provider_id)
      const providerName = asString(offer.provider_name)
      if (!offerId || !providerId || !providerName) continue

      const liveKey = `${normalizeProviderKey(providerId)}::${normalizeBaseGpuKey(gid)}`
      const liveOnDemand = onDemandLiveMap.get(liveKey)
      const liveSpot = spotLiveMap.get(liveKey)
      if (liveOnDemand) matchedLiveKeys.add(liveKey)
      if (liveSpot) matchedLiveKeys.add(liveKey)

      const gpuCount = Math.max(1, Math.trunc(asFiniteNumber(offer.gpu_count) ?? 1))
      const vramGb = asFiniteNumber(liveOnDemand?.vram_gb) ?? asFiniteNumber(offer.vram_gb) ?? baseVram
      const hourlyPriceInr =
        asFiniteNumber(liveOnDemand?.hourly_price_inr) ?? asFiniteNumber(offer.on_demand_hourly_inr)
      const hourlyPriceUsd = asFiniteNumber(liveOnDemand?.hourly_price_usd)
      const spotHourlyInr =
        asFiniteNumber(liveSpot?.hourly_price_inr) ?? asFiniteNumber(offer.spot_hourly_inr)

      const isAvailable = liveOnDemand
        ? typeof liveOnDemand.is_available === 'boolean'
          ? liveOnDemand.is_available
          : null
        : null
      const availableQuantity = liveOnDemand ? asFiniteNumber(liveOnDemand.available_quantity) : null
      const availability = resolveAvailability(isAvailable, availableQuantity)

      rows.push({
        id: offerId,
        gpuId: gid,
        deployGpuId: asString(liveOnDemand?.gpu_id) ?? gid,
        gpuName,
        manufacturer: deriveManufacturer(gpuName),
        architecture: asString(liveOnDemand?.architecture) ?? architecture,
        vramGb,
        memoryType,
        memoryBandwidthGbps: asFiniteNumber(liveOnDemand?.memory_bandwidth_gbps) ?? baseBandwidth,
        fp16Tflops: asFiniteNumber(liveOnDemand?.tensor_tflops_fp16) ?? baseFp16,
        fp8Tflops: asFiniteNumber(liveOnDemand?.tensor_tflops_fp8),
        formFactor,
        gpuCount,
        providerId,
        providerName,
        region: asString(offer.region) ?? asString(liveOnDemand?.region),
        sovereignIndiaHosted:
          typeof offer.sovereign_india_hosted === 'boolean' ? offer.sovereign_india_hosted : null,
        vcpu: asFiniteNumber(offer.vcpu),
        systemRamGb: asFiniteNumber(offer.system_ram_gb),
        billingUnit: asString(offer.billing_unit),
        hourlyPriceInr,
        hourlyPriceUsd,
        spotHourlyInr,
        listRateInrHr,
        storageInrPerGbMonth: asFiniteNumber(offer.storage_inr_per_gb_month),
        availabilityStatus: availability.status,
        availabilityLabel: availability.label,
        availableQuantity,
        supportsNotebooks:
          typeof liveOnDemand?.supports_notebooks === 'boolean'
            ? liveOnDemand.supports_notebooks
            : null,
        recommendedWorkloads,
        priceSource: asString(offer.price_source),
        benchmarks,
      })
    }
  }

  // Append any live non-mock offerings that were not already represented in /api/v1/gpus.
  for (const [liveKey, off] of onDemandLiveMap.entries()) {
    if (matchedLiveKeys.has(liveKey)) continue
    const providerId = asString(off.provider_id)
    const gpuId = asString(off.gpu_id)
    const gpuName = asString(off.name)
    if (!providerId || !gpuId || !gpuName) continue

    const spotOff = spotLiveMap.get(liveKey)
    const isAvailable = typeof off.is_available === 'boolean' ? off.is_available : null
    const availableQuantity = asFiniteNumber(off.available_quantity)
    const availability = resolveAvailability(isAvailable, availableQuantity)

    rows.push({
      id: `${providerId}:${gpuId}`,
      gpuId,
      deployGpuId: gpuId,
      gpuName,
      manufacturer: deriveManufacturer(gpuName),
      architecture: asString(off.architecture),
      vramGb: asFiniteNumber(off.vram_gb),
      memoryType: null,
      memoryBandwidthGbps: asFiniteNumber(off.memory_bandwidth_gbps),
      fp16Tflops: asFiniteNumber(off.tensor_tflops_fp16),
      fp8Tflops: asFiniteNumber(off.tensor_tflops_fp8),
      formFactor: null,
      gpuCount: 1,
      providerId,
      providerName: formatProviderFallbackName(providerId, knownProviderNames),
      region: asString(off.region),
      sovereignIndiaHosted: null,
      vcpu: null,
      systemRamGb: null,
      billingUnit: null,
      hourlyPriceInr: asFiniteNumber(off.hourly_price_inr),
      hourlyPriceUsd: asFiniteNumber(off.hourly_price_usd),
      spotHourlyInr: asFiniteNumber(spotOff?.hourly_price_inr),
      listRateInrHr: null,
      storageInrPerGbMonth: null,
      availabilityStatus: availability.status,
      availabilityLabel: availability.label,
      availableQuantity,
      supportsNotebooks: typeof off.supports_notebooks === 'boolean' ? off.supports_notebooks : null,
      recommendedWorkloads: null,
      priceSource: null,
      benchmarks: [],
    })
  }

  return rows
}

export async function fetchPricingCatalog(signal?: AbortSignal): Promise<PricingGpuRow[]> {
  const headers = { Accept: 'application/json' }
  const [gpusResult, offeringsResult] = await Promise.allSettled([
    fetch(`${INFERENCE_API_BASE}/api/v1/gpus`, { headers, signal }),
    fetch(`${INFERENCE_API_BASE}/api/v1/gpu/offerings`, { headers, signal }),
  ])

  let gpus: RawCatalogGpu[] = []
  let gpusOk = false
  if (gpusResult.status === 'fulfilled' && gpusResult.value.ok) {
    const body = (await gpusResult.value.json().catch(() => null)) as { gpus?: unknown } | null
    if (body && Array.isArray(body.gpus)) {
      gpus = body.gpus as RawCatalogGpu[]
      gpusOk = true
    }
  } else if (gpusResult.status === 'rejected' && (gpusResult.reason as { name?: string })?.name === 'AbortError') {
    throw gpusResult.reason
  }

  let offerings: RawLiveOffering[] = []
  let offeringsOk = false
  if (offeringsResult.status === 'fulfilled' && offeringsResult.value.ok) {
    const body = (await offeringsResult.value.json().catch(() => null)) as { offerings?: unknown } | null
    if (body && Array.isArray(body.offerings)) {
      offerings = body.offerings as RawLiveOffering[]
      offeringsOk = true
    }
  } else if (
    offeringsResult.status === 'rejected' &&
    (offeringsResult.reason as { name?: string })?.name === 'AbortError'
  ) {
    throw offeringsResult.reason
  }

  if (!gpusOk && !offeringsOk) {
    throw new Error('Unable to load GPU pricing catalog from the backend.')
  }

  return buildPricingCatalogRows(gpus, offerings)
}

export function filterPricingRows(rows: PricingGpuRow[], filters: PricingFilters): PricingGpuRow[] {
  const q = filters.query.trim().toLowerCase()
  return rows.filter((row) => {
    if (filters.manufacturer !== 'all' && row.manufacturer !== filters.manufacturer) return false
    if (filters.vram !== 'all') {
      const targetVram = Number(filters.vram)
      if (!Number.isFinite(targetVram) || row.vramGb !== targetVram) return false
    }
    if (filters.provider !== 'all' && row.providerName !== filters.provider) return false
    if (filters.availability !== 'all' && row.availabilityStatus !== filters.availability) return false
    if (!q) return true
    return [row.gpuName, row.architecture, row.providerName, row.region]
      .some((field) => (field ?? '').toLowerCase().includes(q))
  })
}

export function sortPricingRows(rows: PricingGpuRow[], sort: PricingSort): PricingGpuRow[] {
  const tieBreak = (a: PricingGpuRow, b: PricingGpuRow) =>
    (b.vramGb ?? -1) - (a.vramGb ?? -1) ||
    a.gpuName.localeCompare(b.gpuName) ||
    a.providerName.localeCompare(b.providerName)

  const copy = [...rows]
  if (sort === 'price-desc') {
    return copy.sort((a, b) => {
      if (a.hourlyPriceInr === null && b.hourlyPriceInr === null) return tieBreak(a, b)
      if (a.hourlyPriceInr === null) return 1
      if (b.hourlyPriceInr === null) return -1
      return b.hourlyPriceInr - a.hourlyPriceInr || tieBreak(a, b)
    })
  }
  return copy.sort((a, b) => {
    if (a.hourlyPriceInr === null && b.hourlyPriceInr === null) return tieBreak(a, b)
    if (a.hourlyPriceInr === null) return 1
    if (b.hourlyPriceInr === null) return -1
    return a.hourlyPriceInr - b.hourlyPriceInr || tieBreak(a, b)
  })
}

export function selectPricingFilterOptions(rows: PricingGpuRow[]): {
  manufacturers: string[]
  vramCapacities: number[]
  providers: string[]
  availabilities: Array<{ value: AvailabilityStatus; label: string }>
} {
  const manufacturers = new Set<string>()
  const vrams = new Set<number>()
  const providers = new Set<string>()
  const availabilityStatuses = new Set<AvailabilityStatus>()

  for (const row of rows) {
    if (row.manufacturer) manufacturers.add(row.manufacturer)
    if (row.vramGb !== null) vrams.add(row.vramGb)
    providers.add(row.providerName)
    availabilityStatuses.add(row.availabilityStatus)
  }

  const availabilityOrder: Array<{ value: AvailabilityStatus; label: string }> = [
    { value: 'available', label: 'Available' },
    { value: 'catalog', label: 'Rate card' },
    { value: 'unavailable', label: 'Unavailable' },
  ]

  return {
    manufacturers: [...manufacturers].sort((a, b) => a.localeCompare(b)),
    vramCapacities: [...vrams].sort((a, b) => a - b),
    providers: [...providers].sort((a, b) => a.localeCompare(b)),
    availabilities: availabilityOrder.filter((item) => availabilityStatuses.has(item.value)),
  }
}

export function formatHourlyInr(amount: number | null): string {
  if (amount === null || !Number.isFinite(amount)) return '—'
  return `₹${amount.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}/hr`
}
