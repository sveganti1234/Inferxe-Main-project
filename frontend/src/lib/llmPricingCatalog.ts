import { INFERENCE_API_BASE } from './apiConfig'

export type LlmTokenType = 'input' | 'output'
export type LlmPricingSort = 'price-asc' | 'price-desc' | 'name-asc'

export interface LlmPricingRow {
  id: string
  canonicalModel: string
  displayName: string
  description: string
  providerId: string
  providerLabel: string
  enabled: boolean
  free: boolean
  priced: boolean
  tags: string[]
  inputInrPer1m: number | null
  outputInrPer1m: number | null
}

export interface LlmPricingCatalogResponse {
  currency: string
  models: LlmPricingRow[]
}

interface RawLlmPricingModel {
  id?: unknown
  model?: unknown
  provider?: unknown
  enabled?: unknown
  free?: unknown
  priced?: unknown
  tags?: unknown
  input_inr_per_1m?: unknown
  output_inr_per_1m?: unknown
}

const PROVIDER_LABELS: Record<string, string> = {
  groq: 'Groq',
  openrouter: 'OpenRouter',
  gemini: 'Google Gemini',
  cerebras: 'Cerebras',
  nvidia: 'NVIDIA',
  ollama: 'Ollama',
}

/** Verified human-readable titles for canonical model IDs present in Inferxe's registry. */
const KNOWN_MODEL_NAMES: Record<string, string> = {
  'meta-llama/llama-3.1-8b-instruct': 'Llama 3.1 8B Instruct',
  'meta-llama/llama-3.1-70b-instruct': 'Llama 3.1 70B Instruct',
  'mistralai/mistral-small-24b-instruct-2501': 'Mistral Small 24B',
}

/** Capability tag labels matching `SPECIALITIES` in `features/llm/data/chatClient.ts`. */
const TAG_DESCRIPTIONS: Record<string, string> = {
  code: 'Code generation & tool use',
  reasoning: 'Complex reasoning',
  vision: 'Documents & images',
  audio: 'Audio & video input',
  fast: 'Fast, low-latency responses',
}

function asString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function asNonNegativeFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  return null
}

export function formatProviderLabel(providerId: string): string {
  const key = providerId.trim().toLowerCase()
  if (PROVIDER_LABELS[key]) return PROVIDER_LABELS[key]
  return providerId
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

export function deriveModelDisplayName(canonicalModel: string): string {
  const normalized = canonicalModel.trim().toLowerCase()
  if (KNOWN_MODEL_NAMES[normalized]) return KNOWN_MODEL_NAMES[normalized]
  const slash = canonicalModel.indexOf('/')
  return slash > 0 ? canonicalModel.slice(slash + 1) : canonicalModel
}

export function deriveModelDescription(tags: string[], free: boolean, priced: boolean): string {
  const parts = tags
    .map((tag) => TAG_DESCRIPTIONS[tag.toLowerCase()] ?? tag)
    .filter(Boolean)
  const base = parts.length > 0 ? parts.join(' · ') : 'General-purpose language model'
  if (free) return `${base} — Free tier (shared capacity, dev & testing)`
  if (!priced) return `${base} — Pricing not yet published`
  return base
}

export function normalizeLlmPricingRows(rawModels: unknown): LlmPricingRow[] {
  if (!Array.isArray(rawModels)) return []
  const rows: LlmPricingRow[] = []

  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue
    const raw = item as RawLlmPricingModel
    const id = asString(raw.id)
    if (!id) continue

    const providerId = (asString(raw.provider) ?? id.split('/')[0] ?? 'unknown').toLowerCase()
    const canonicalModel = asString(raw.model) ?? (id.includes('/') ? id.slice(id.indexOf('/') + 1) : id)
    const tags = Array.isArray(raw.tags)
      ? raw.tags.map((t) => asString(t)).filter((t): t is string => t !== null)
      : []
    const free = raw.free === true
    const inputRaw = asNonNegativeFiniteNumber(raw.input_inr_per_1m)
    const outputRaw = asNonNegativeFiniteNumber(raw.output_inr_per_1m)
    const priced = raw.priced === true && (inputRaw !== null || outputRaw !== null)

    rows.push({
      id,
      canonicalModel,
      displayName: deriveModelDisplayName(canonicalModel),
      description: deriveModelDescription(tags, free, priced),
      providerId,
      providerLabel: formatProviderLabel(providerId),
      enabled: raw.enabled === true,
      free,
      priced,
      tags,
      inputInrPer1m: priced ? inputRaw : null,
      outputInrPer1m: priced ? outputRaw : null,
    })
  }

  return rows
}

export async function fetchLlmPricingCatalog(signal?: AbortSignal): Promise<LlmPricingCatalogResponse> {
  const endpoint = `${INFERENCE_API_BASE}/api/v1/llm/pricing`
  const res = await fetch(endpoint, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  })
  const payload = (await res.json().catch(() => null)) as {
    currency?: unknown
    models?: unknown
    detail?: unknown
    error?: unknown
  } | null

  if (!res.ok || !payload || !Array.isArray(payload.models)) {
    const message =
      (typeof payload?.detail === 'string' && payload.detail.trim()) ||
      (typeof payload?.error === 'string' && payload.error.trim()) ||
      'Unable to load LLM pricing.'
    throw new Error(message)
  }

  return {
    currency: asString(payload.currency) ?? 'INR',
    models: normalizeLlmPricingRows(payload.models),
  }
}

export function getTokenPrice(row: LlmPricingRow, tokenType: LlmTokenType): number | null {
  if (!row.priced) return null
  return tokenType === 'input' ? row.inputInrPer1m : row.outputInrPer1m
}

/**
 * Formats an INR rate per 1M tokens. Preserves precision for sub-₹1 rates so small costs do not round to ₹0.00.
 */
export function formatLlmPriceInr(amountInr: number | null): string {
  if (amountInr === null || !Number.isFinite(amountInr)) return 'Unavailable'
  if (amountInr === 0) return '₹0.00'
  if (amountInr >= 1) {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amountInr)
  }
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  }).format(amountInr)
}

export function filterLlmPricingRows(
  rows: LlmPricingRow[],
  filters: { query: string; provider: string },
): LlmPricingRow[] {
  const q = filters.query.trim().toLowerCase()
  const provider = filters.provider.trim().toLowerCase()

  return rows.filter((row) => {
    if (provider && provider !== 'all' && row.providerId !== provider) return false
    if (!q) return true
    return [
      row.displayName,
      row.canonicalModel,
      row.id,
      row.description,
      row.providerLabel,
      row.providerId,
      ...row.tags,
    ].some((field) => field.toLowerCase().includes(q))
  })
}

export function sortLlmPricingRows(
  rows: LlmPricingRow[],
  tokenType: LlmTokenType,
  sort: LlmPricingSort,
): LlmPricingRow[] {
  return [...rows].sort((a, b) => {
    if (sort === 'name-asc') {
      return a.displayName.localeCompare(b.displayName) || a.providerLabel.localeCompare(b.providerLabel)
    }

    const ap = getTokenPrice(a, tokenType)
    const bp = getTokenPrice(b, tokenType)
    // Always keep unpriced/unavailable models after priced models.
    if (ap === null && bp === null) {
      return a.displayName.localeCompare(b.displayName) || a.providerLabel.localeCompare(b.providerLabel)
    }
    if (ap === null) return 1
    if (bp === null) return -1

    const diff = sort === 'price-asc' ? ap - bp : bp - ap
    if (diff !== 0) return diff
    return a.displayName.localeCompare(b.displayName) || a.providerLabel.localeCompare(b.providerLabel)
  })
}
