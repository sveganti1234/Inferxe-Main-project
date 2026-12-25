/**
 * Client for the Playground on the unified LLM inference gateway (GPU inference API, /api/v1):
 *   GET  /api/v1/inference/models   every model, its provider, whether it is enabled, and the customer price
 *   GET  /api/v1/models             the OpenAI-style list, including routed models (any provider) and "auto"
 *   POST /api/v1/chat/completions   the reply, streamed as server-sent events, with provider, usage, cost and fallbacks
 *   GET  /api/v1/inference/stats    live per-provider latency and success rate
 *   GET  /api/v1/usage              the customer's recorded requests, tokens and cost
 * Every request carries the customer's Cognito session token, which the server verifies; no API key, provider key
 * or other secret is ever held in the browser. Each call is recorded against the signed-in customer.
 */
import { ensureFreshSession } from '../../../lib/authStore'
import { apiErrorDetail, INFERENCE_API_BASE } from '../../../lib/apiConfig'

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: ChatContent
}

export interface ChatTextPart {
  type: 'text'
  text: string
}

export interface ChatImagePart {
  type: 'image_url'
  image_url: { url: string; detail?: 'auto' | 'low' | 'high' }
}

export type ChatContentPart = ChatTextPart | ChatImagePart
export type ChatContent = string | ChatContentPart[]

export interface GatewayModel {
  id: string
  provider: string
  enabled: boolean
  /** What the model is built for (`llm_router.TAGS`): 'code', 'reasoning', 'vision', 'audio', 'fast'. */
  tags: string[]
  /** The provider serves it at no charge: shared, rate-limited capacity meant for development and testing. */
  free: boolean
  /** Customer price including commission, per 1M tokens, in `currency`. */
  inputPer1m: number
  outputPer1m: number
}

export interface ChatAvailability {
  /** At least one model can answer. */
  enabled: boolean
  /** The default model is the server's simulated demo provider. */
  demo: boolean
  /** Every model the gateway lists, enabled or not, default first. */
  models: GatewayModel[]
  defaultModel: string
  currency: string
}

export interface ChatReply {
  reply: string
  model: string
  provider: string
  usage: { promptTokens: number; completionTokens: number; totalTokens: number }
  latencyMs: number | null
  cost: number | null
  currency: string
  /** Providers that failed before this one answered (automatic fallback). */
  fallbackFrom: string[]
}

export type Route = 'cheapest' | 'fastest'

/** A model the gateway routes to any provider serving it ("auto": any model). */
export interface RoutedModel {
  id: string
  providers: string[]
}

export interface EndpointStats {
  requests: number
  successRate: number
  p50LatencyMs: number | null
  outputTokensPerSec: number | null
}

/** One provider's offer of a model, with live stats over the last 24 hours (null: no traffic yet). */
export interface Endpoint extends GatewayModel {
  model: string
  stats: EndpointStats | null
}

export interface UsageSummary {
  requests: number
  successful: number
  failed: number
  inputTokens: number
  outputTokens: number
  tokens: number
  cost: number
  avgLatencyMs: number | null
  records: InferenceUsageRecord[]
}

export interface InferenceUsageRecord {
  id: string
  createdAt: string | null
  model: string
  provider: string
  inputTokens: number
  outputTokens: number
  totalTokens: number
  latencyMs: number | null
  status: string
  cost: number
  errorMessage: string | null
}

export interface ModelUsageEntry {
  model: string
  requests: number
  inputTokens: number
  outputTokens: number
  cost: number
}

export interface DetailedUsageSummary {
  requests: number
  successful: number
  failed: number
  inputTokens: number
  outputTokens: number
  tokens: number
  cost: number
  unbilledInr: number
  avgLatencyMs: number | null
  currency: string
  byModel: ModelUsageEntry[]
  /** Per-request rows, newest first; empty unless fetched with includeRecords. */
  records: InferenceUsageRecord[]
}

export const CHAT_MAX_MESSAGE_CHARS = 4000
export const CHAT_MAX_MESSAGES = 20
export const CHAT_MAX_TOTAL_CHARS = 100000
export const CHAT_MAX_TOTAL_IMAGE_CHARS = Math.ceil((8 * 1024 * 1024 * 4) / 3) + 256
/** Output budget per reply (the gateway accepts 1..4096). */
export const CHAT_MAX_TOKENS = 1024

const API = `${INFERENCE_API_BASE}/api/v1`

export class ChatError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message)
  }
}

/** Bearer header from the current customer session. Refuses to call the server without one. */
async function authHeaders(): Promise<Record<string, string>> {
  const session = await ensureFreshSession()
  const token = session?.token?.trim()
  if (!token) throw new ChatError('Sign in to use the LLM portal.', 401)
  return { Authorization: `Bearer ${token}` }
}

const STATUS_MESSAGES: Record<number, string> = {
  401: 'Your session has expired. Sign in again.',
  402: 'Insufficient wallet credits. Add credits in Billing to continue.',
  429: 'Too many requests right now. Wait a moment and try again.',
  504: 'The model took too long to answer. Try again.',
}

const isAbort = (err: unknown) => (err as { name?: string })?.name === 'AbortError'

async function request(path: string, init: RequestInit, accept = 'application/json'): Promise<Response> {
  const headers = await authHeaders()
  try {
    return await fetch(`${API}${path}`, { ...init, headers: { Accept: accept, ...(init.headers as object), ...headers } })
  } catch (err) {
    if (isAbort(err)) throw new ChatError('Stopped.')
    throw new ChatError('The inference service could not be reached. Check your connection and try again.')
  }
}

async function call(path: string, init: RequestInit, fallback: string): Promise<Record<string, unknown>> {
  const res = await request(path, init)
  const data = await res.json().catch(() => null)
  if (!res.ok || !data) throw new ChatError(apiErrorDetail(data, STATUS_MESSAGES[res.status] ?? fallback), res.status)
  return data
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

function nonNegativeNumber(value: unknown, field: string, integer = false): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    (integer && !Number.isInteger(value))
  ) {
    throw new ChatError(`Usage history returned an invalid ${field}.`)
  }
  return value
}

export async function fetchChatAvailability(signal?: AbortSignal): Promise<ChatAvailability> {
  const data = await call('/inference/models', { signal }, 'The model list is unavailable.')
  const models: GatewayModel[] = (Array.isArray(data.models) ? data.models : [])
    .filter((m): m is Record<string, unknown> => !!m && typeof (m as { id?: unknown }).id === 'string')
    .map((m) => ({
      id: m.id as string,
      provider: String(m.provider ?? ''),
      enabled: m.enabled === true,
      tags: Array.isArray(m.tags) ? m.tags.filter((t): t is string => typeof t === 'string') : [],
      free: m.free === true,
      inputPer1m: num(m.input_inr_per_1m),
      outputPer1m: num(m.output_inr_per_1m),
    }))
  const defaultModel = typeof data.default_model === 'string' ? data.default_model : ''
  return {
    enabled: models.some((m) => m.enabled),
    demo: models.some((m) => m.id === defaultModel && m.provider === 'demo'),
    models,
    defaultModel,
    currency: typeof data.currency === 'string' ? data.currency : 'INR',
  }
}

/** The conversation that fits the size limits: the most recent turns, starting on a user turn. */
export function trimHistory(messages: ChatMessage[]): ChatMessage[] {
  const kept: ChatMessage[] = []
  let total = 0
  let imageChars = 0
  for (let i = messages.length - 1; i >= 0 && kept.length < CHAT_MAX_MESSAGES; i--) {
    const source = messages[i]
    const m = {
      ...source,
      content: typeof source.content === 'string'
        ? source.content.slice(0, CHAT_MAX_MESSAGE_CHARS)
        : source.content,
    }
    const textLength = typeof m.content === 'string'
      ? m.content.length
      : m.content.reduce((sum, part) => sum + (part.type === 'text' ? part.text.length : 0), 0)
    const messageImageChars = typeof m.content === 'string'
      ? 0
      : m.content.reduce((sum, part) => sum + (part.type === 'image_url' ? part.image_url.url.length : 0), 0)
    if (total + textLength > CHAT_MAX_TOTAL_CHARS || imageChars + messageImageChars > CHAT_MAX_TOTAL_IMAGE_CHARS) break
    total += textLength
    imageChars += messageImageChars
    kept.unshift(m)
  }
  while (kept.length && kept[0].role !== 'user') kept.shift()
  return kept
}

const records = (v: unknown): Record<string, unknown>[] =>
  (Array.isArray(v) ? v : []).filter((m): m is Record<string, unknown> => !!m && typeof (m as { id?: unknown }).id === 'string')

/** Routed models from the OpenAI-style list: a model on any provider serving it, and "auto". */
export async function fetchRoutedModels(signal?: AbortSignal): Promise<RoutedModel[]> {
  const data = await call('/models', { signal }, 'The model list is unavailable.')
  return records(data.data)
    .filter((m) => m.owned_by === 'inferxe-router' && m.enabled === true)
    .map((m) => ({ id: m.id as string, providers: Array.isArray(m.providers) ? m.providers.map(String) : [] }))
}

/** Every provider offer with its price and live stats, for the LLM catalog. */
export async function fetchEndpoints(signal?: AbortSignal): Promise<Endpoint[]> {
  const data = await call('/models', { signal }, 'The model list is unavailable.')
  return records(data.data)
    .filter((m) => m.owned_by !== 'inferxe-router' && typeof m.model === 'string')
    .map((m) => {
      const s = m.stats as Record<string, unknown> | null | undefined
      const orNull = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
      return {
        id: m.id as string,
        provider: String(m.owned_by ?? ''),
        enabled: m.enabled === true,
        tags: Array.isArray(m.tags) ? m.tags.filter((t): t is string => typeof t === 'string') : [],
        free: m.free === true,
        inputPer1m: num(m.input_inr_per_1m),
        outputPer1m: num(m.output_inr_per_1m),
        model: m.model as string,
        stats: s ? { requests: num(s.requests), successRate: num(s.success_rate), p50LatencyMs: orNull(s.p50_latency_ms), outputTokensPerSec: orNull(s.output_tokens_per_sec) } : null,
      }
    })
}

/**
 * Streams one reply from POST /chat/completions (the OpenAI format): `onText` gets the reply so far as it arrives.
 * The full conversation is sent as messages; the last chunk carries usage, cost and the providers tried.
 */
export async function sendChat(
  messages: ChatMessage[],
  model: string,
  signal?: AbortSignal,
  { route = 'cheapest', onText }: { route?: Route; onText?: (replySoFar: string) => void } = {},
): Promise<ChatReply> {
  const res = await request(
    '/chat/completions',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Inferxe-Surface': 'llm-playground' },
      body: JSON.stringify({ model, messages: trimHistory(messages), max_tokens: CHAT_MAX_TOKENS, stream: true, route }),
      signal,
    },
    'text/event-stream',
  )
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => null)
    throw new ChatError(apiErrorDetail(data, STATUS_MESSAGES[res.status] ?? 'The model could not answer this message.'), res.status)
  }

  let reply = ''
  let last: Record<string, unknown> | null = null
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      for (let cut = buffer.indexOf('\n\n'); cut >= 0; cut = buffer.indexOf('\n\n')) {
        const line = buffer.slice(0, cut).trim()
        buffer = buffer.slice(cut + 2)
        const payload = line.startsWith('data:') ? line.slice(5).trim() : ''
        if (!payload || payload === '[DONE]') continue
        const event = JSON.parse(payload) as Record<string, unknown>
        const error = event.error as { message?: unknown } | undefined
        if (error) throw new ChatError(typeof error.message === 'string' ? error.message : 'The model stopped mid-reply. Try again.')
        const choices = Array.isArray(event.choices) ? (event.choices as { delta?: { content?: unknown } }[]) : []
        const text = choices[0]?.delta?.content
        if (typeof text === 'string' && text) {
          reply += text
          onText?.(reply)
        }
        if (event.usage) last = event
      }
    }
  } catch (err) {
    if (err instanceof ChatError) throw err
    if (isAbort(err)) throw new ChatError('Stopped.')
    throw new ChatError('The connection to the model was interrupted. Try again.')
  }
  if (!last) throw new ChatError('The model stopped before finishing. Try again.')

  const usage = (last.usage ?? {}) as Record<string, unknown>
  const attempts = Array.isArray(last.attempts) ? (last.attempts as { provider?: unknown; status?: unknown }[]) : []
  return {
    reply,
    model: String(last.model ?? model),
    provider: String(last.provider ?? ''),
    usage: { promptTokens: num(usage.prompt_tokens), completionTokens: num(usage.completion_tokens), totalTokens: num(usage.total_tokens) },
    latencyMs: typeof last.latency_ms === 'number' ? last.latency_ms : null,
    cost: typeof last.cost === 'number' ? last.cost : null,
    currency: typeof last.currency === 'string' ? last.currency : 'INR',
    fallbackFrom: attempts.filter((a) => a.status === 'failed').map((a) => String(a.provider ?? '')),
  }
}

/** One sanitized /usage record; throws on a malformed row rather than showing wrong numbers. */
function parseUsageRecord(value: unknown): InferenceUsageRecord {
  if (!value || typeof value !== 'object') throw new ChatError('Usage history returned an invalid record.')
  const row = value as Record<string, unknown>
  if (
    typeof row.id !== 'string' ||
    typeof row.status !== 'string' ||
    (row.created_at !== null && typeof row.created_at !== 'string') ||
    (row.model !== null && typeof row.model !== 'string') ||
    (row.provider !== null && typeof row.provider !== 'string') ||
    (row.latency_ms !== null && (typeof row.latency_ms !== 'number' || !Number.isFinite(row.latency_ms))) ||
    (row.error_message !== null && typeof row.error_message !== 'string')
  ) {
    throw new ChatError('Usage history returned an invalid record.')
  }
  const inputTokens = nonNegativeNumber(row.input_tokens, 'input token count', true)
  const outputTokens = nonNegativeNumber(row.output_tokens, 'output token count', true)
  return {
    id: row.id,
    createdAt: typeof row.created_at === 'string' ? row.created_at : null,
    model: typeof row.model === 'string' && row.model ? row.model : 'Unknown model',
    provider: typeof row.provider === 'string' && row.provider ? row.provider : 'Unknown provider',
    inputTokens,
    outputTokens,
    totalTokens: nonNegativeNumber(row.total_tokens, 'total token count', true),
    latencyMs: typeof row.latency_ms === 'number' ? row.latency_ms : null,
    status: row.status,
    cost: nonNegativeNumber(row.cost, 'recorded cost'),
    errorMessage: typeof row.error_message === 'string' ? row.error_message : null,
  }
}

/** Summary and sanitized details over the customer's most recent recorded requests. */
export async function fetchUsage(signal?: AbortSignal): Promise<UsageSummary> {
  const data = await call('/usage?limit=1000&include_records=true', { signal }, 'Usage is unavailable.')
  if (!Array.isArray(data.records)) throw new ChatError('Usage history is unavailable.')
  const records = data.records.map(parseUsageRecord)
  const inputTokens = nonNegativeNumber(data.input_tokens, 'input token summary', true)
  const outputTokens = nonNegativeNumber(data.output_tokens, 'output token summary', true)
  const requests = nonNegativeNumber(data.requests, 'request count', true)
  const successful = nonNegativeNumber(data.successful, 'successful request count', true)
  const failed = nonNegativeNumber(data.failed, 'failed request count', true)
  const cost = nonNegativeNumber(data.cost, 'usage cost')
  if (typeof data.avg_latency_ms !== 'number' && data.avg_latency_ms !== null) {
    throw new ChatError('Usage history returned an invalid average latency.')
  }
  return {
    requests,
    successful,
    failed,
    inputTokens,
    outputTokens,
    tokens: inputTokens + outputTokens,
    cost,
    avgLatencyMs: typeof data.avg_latency_ms === 'number' && Number.isFinite(data.avg_latency_ms) ? data.avg_latency_ms : null,
    records,
  }
}

/** Full usage and per-model cost breakdown from GET /api/v1/usage. */
export async function fetchDetailedUsage(signal?: AbortSignal, limit = 1000, includeRecords = false): Promise<DetailedUsageSummary> {
  const query = `limit=${Math.min(Math.max(limit, 1), 1000)}${includeRecords ? '&include_records=true' : ''}`
  const data = await call(`/usage?${query}`, { signal }, 'Usage is unavailable.')
  const inputTokens = num(data.input_tokens)
  const outputTokens = num(data.output_tokens)
  const rawByModel = (data.by_model && typeof data.by_model === 'object' ? data.by_model : {}) as Record<string, unknown>
  const byModel: ModelUsageEntry[] = Object.entries(rawByModel)
    .map(([model, raw]) => {
      const m = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
      return {
        model,
        requests: num(m.requests),
        inputTokens: num(m.input_tokens),
        outputTokens: num(m.output_tokens),
        cost: num(m.cost),
      }
    })
    .sort((a, b) => b.cost - a.cost || b.requests - a.requests || a.model.localeCompare(b.model))
  return {
    requests: num(data.requests),
    successful: num(data.successful),
    failed: num(data.failed),
    inputTokens,
    outputTokens,
    tokens: inputTokens + outputTokens,
    cost: num(data.cost),
    unbilledInr: num(data.unbilled_inr),
    avgLatencyMs: typeof data.avg_latency_ms === 'number' && Number.isFinite(data.avg_latency_ms) ? data.avg_latency_ms : null,
    currency: typeof data.currency === 'string' && data.currency ? data.currency : 'INR',
    byModel,
    records: includeRecords && Array.isArray(data.records) ? data.records.map(parseUsageRecord) : [],
  }
}

/** "₹0.0042": enough digits that a fraction-of-a-paisa request price is not shown as zero. */
export function formatPrice(amount: number, currency = 'INR'): string {
  const digits = amount >= 1 || amount === 0 ? { maximumFractionDigits: 2 } : { maximumSignificantDigits: 3 }
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency, ...digits }).format(amount)
}

/** "openai/gpt-oss-20b" from "groq/openai/gpt-oss-20b": the id without its provider prefix. */
export function modelName(m: Pick<GatewayModel, 'id' | 'provider'>): string {
  return m.id.startsWith(`${m.provider}/`) ? m.id.slice(m.provider.length + 1) : m.id
}

/**
 * The tasks the picker offers, in the order it shows them, each naming the capability tag the gateway serves it with.
 * A task with no model is dropped, so this list may name a tag nothing carries yet (research has no model at all).
 */
export const SPECIALITIES: { tag: string; label: string; blurb: string }[] = [
  { tag: 'code', label: 'Writing code', blurb: 'Built for coding and multi-step tool use' },
  { tag: 'reasoning', label: 'Complex reasoning', blurb: 'Thinks step by step before answering' },
  { tag: 'vision', label: 'Documents & images', blurb: 'Reads screenshots, scans and diagrams' },
  { tag: 'audio', label: 'Audio & video', blurb: 'Takes sound and video as input' },
  { tag: 'fast', label: 'Fast & cheap', blurb: 'Lowest latency, for high-volume work' },
]

export interface SpecialityGroup {
  tag: string
  label: string
  blurb: string
  /** Best first; the first entry is the one the picker marks "Recommended". */
  models: GatewayModel[]
}

/**
 * Models grouped by what they are built for, best first within each task.
 *
 * "Best" is price, paid before free -- we have no quality scores of our own, and a free endpoint is shared,
 * rate-limited capacity, so it is offered but never recommended over a paid one. A model built for several tasks
 * appears under each. Models with no tag are not a task of their own: they stay reachable by search and "Auto".
 */
export function groupBySpeciality(models: GatewayModel[]): SpecialityGroup[] {
  const rank = (m: GatewayModel) => [m.free ? 1 : 0, m.inputPer1m + m.outputPer1m, m.id] as const
  return SPECIALITIES.map(({ tag, label, blurb }) => ({
    tag,
    label,
    blurb,
    models: models
      .filter((m) => m.enabled && m.tags.includes(tag))
      .sort((a, b) => {
        const [af, ap, ai] = rank(a)
        const [bf, bp, bi] = rank(b)
        return af - bf || ap - bp || ai.localeCompare(bi)
      }),
  })).filter((g) => g.models.length > 0)
}
