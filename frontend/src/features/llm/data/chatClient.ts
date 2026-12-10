/**
 * Client for the Playground on the unified LLM inference gateway (GPU inference API, /api/v1):
 *   GET  /api/v1/inference/models   every model, its provider, whether it is enabled, and the customer price
 *   POST /api/v1/inference          one completion from the chosen model (Groq, OpenRouter, Gemini, NVIDIA, ...)
 *   GET  /api/v1/usage              the customer's recorded requests, tokens and cost
 * Every request carries the customer's Cognito session token, which the server verifies; no API key, provider key
 * or other secret is ever held in the browser. Each call is recorded against the signed-in customer.
 */
import { ensureFreshSession } from '../../../lib/authStore'
import { apiErrorDetail, INFERENCE_API_BASE } from '../../../lib/apiConfig'

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface GatewayModel {
  id: string
  provider: string
  enabled: boolean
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
}

export interface UsageSummary {
  requests: number
  tokens: number
  cost: number
}

export const CHAT_MAX_MESSAGE_CHARS = 4000
export const CHAT_MAX_MESSAGES = 20
export const CHAT_MAX_TOTAL_CHARS = 16000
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

async function call(path: string, init: RequestInit, fallback: string): Promise<Record<string, unknown>> {
  const headers = await authHeaders()
  let res: Response
  try {
    res = await fetch(`${API}${path}`, { ...init, headers: { Accept: 'application/json', ...(init.headers as object), ...headers } })
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError') throw new ChatError('Stopped.')
    throw new ChatError('The inference service could not be reached. Check your connection and try again.')
  }
  const data = await res.json().catch(() => null)
  if (!res.ok || !data) {
    const status: Record<number, string> = {
      401: 'Your session has expired. Sign in again.',
      429: 'Too many requests right now. Wait a moment and try again.',
      504: 'The model took too long to answer. Try again.',
    }
    throw new ChatError(apiErrorDetail(data, status[res.status] ?? fallback), res.status)
  }
  return data
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

export async function fetchChatAvailability(signal?: AbortSignal): Promise<ChatAvailability> {
  const data = await call('/inference/models', { signal }, 'The model list is unavailable.')
  const models: GatewayModel[] = (Array.isArray(data.models) ? data.models : [])
    .filter((m): m is Record<string, unknown> => !!m && typeof (m as { id?: unknown }).id === 'string')
    .map((m) => ({
      id: m.id as string,
      provider: String(m.provider ?? ''),
      enabled: m.enabled === true,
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
  for (let i = messages.length - 1; i >= 0 && kept.length < CHAT_MAX_MESSAGES; i--) {
    const m = { ...messages[i], content: messages[i].content.slice(0, CHAT_MAX_MESSAGE_CHARS) }
    if (total + m.content.length > CHAT_MAX_TOTAL_CHARS) break
    total += m.content.length
    kept.unshift(m)
  }
  while (kept.length && kept[0].role !== 'user') kept.shift()
  return kept
}

/** The gateway takes one prompt: a lone message as is, a longer conversation as a transcript ending on the reply. */
export function buildPrompt(messages: ChatMessage[]): string {
  const kept = trimHistory(messages)
  if (kept.length === 1) return kept[0].content
  return `${kept.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`).join('\n\n')}\n\nAssistant:`
}

export async function sendChat(messages: ChatMessage[], model: string, signal?: AbortSignal): Promise<ChatReply> {
  const data = await call(
    '/inference',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt: buildPrompt(messages), max_tokens: CHAT_MAX_TOKENS }),
      signal,
    },
    'The model could not answer this message.',
  )
  if (typeof data.response !== 'string') throw new ChatError('The model returned an unreadable answer.')
  const usage = (data.usage ?? {}) as Record<string, unknown>
  return {
    reply: data.response,
    model: String(data.model ?? model),
    provider: String(data.provider ?? ''),
    usage: { promptTokens: num(usage.prompt_tokens), completionTokens: num(usage.completion_tokens), totalTokens: num(usage.total_tokens) },
    latencyMs: typeof data.latency_ms === 'number' ? data.latency_ms : null,
    cost: typeof data.cost === 'number' ? data.cost : null,
    currency: typeof data.currency === 'string' ? data.currency : 'INR',
  }
}

/** Totals over the customer's most recent recorded requests (all API keys and the Playground). */
export async function fetchUsage(signal?: AbortSignal): Promise<UsageSummary> {
  const data = await call('/usage', { signal }, 'Usage is unavailable.')
  return { requests: num(data.requests), tokens: num(data.input_tokens) + num(data.output_tokens), cost: num(data.cost) }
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
