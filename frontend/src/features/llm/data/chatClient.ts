/**
 * Client for the LLM portal chat: GET/POST /api/llm/chat on the LLM portal service (separate from the GPU inference API).
 * Every request carries the customer's Cognito session token; the server rejects anonymous calls.
 * The server picks the model from the latest user message; the response names the model that answered.
 */
import { ensureFreshSession } from '../../../lib/authStore'
import { apiErrorDetail } from '../../../lib/apiConfig'

export type ChatRoute = 'fast' | 'code' | 'reasoning'

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface ChatReply {
  reply: string
  model: string
  /** 'selected' when the customer pinned a model from the marketplace. */
  route: ChatRoute | 'selected'
  routeLabel: string
  usage: { promptTokens: number; completionTokens: number; totalTokens: number }
}

export interface ChatAvailability {
  enabled: boolean
  demo: boolean
  routes: Record<ChatRoute, string>
  /** Every model the portal may use, default first. */
  models: string[]
  defaultModel: string
}

export const CHAT_MAX_MESSAGE_CHARS = 4000
export const CHAT_MAX_MESSAGES = 20
export const CHAT_MAX_TOTAL_CHARS = 16000

/** Same-origin by default (Vite proxies /api/llm to the portal service); set VITE_LLM_API_ENDPOINT to call it elsewhere. */
const LLM_API_BASE = ((import.meta.env.VITE_LLM_API_ENDPOINT as string | undefined) || '').trim().replace(/\/$/, '')
const ENDPOINT = `${LLM_API_BASE}/api/llm/chat`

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

export async function fetchChatAvailability(signal?: AbortSignal): Promise<ChatAvailability> {
  const headers = await authHeaders()
  let res: Response
  try {
    res = await fetch(`${ENDPOINT}/models`, { headers: { Accept: 'application/json', ...headers }, signal })
  } catch {
    throw new ChatError('The chat service could not be reached.')
  }
  const data = await res.json().catch(() => null)
  if (!res.ok || !data) throw new ChatError(apiErrorDetail(data, 'The chat service is unavailable.'), res.status)
  return {
    enabled: Boolean(data.enabled),
    demo: Boolean(data.demo),
    routes: data.routes,
    models: Array.isArray(data.models) ? data.models : [],
    defaultModel: data.default_model ?? '',
  }
}

/** The conversation the server will accept: the most recent turns that fit its message and size limits. */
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

export interface ChatSendOptions {
  /** Pin every reply to this allow-listed model; omit for automatic routing. */
  model?: string
  maxTokens?: number
  temperature?: number
}

/** Without `model` the server routes each message; with one (from the marketplace) every reply comes from it. */
export async function sendChat(
  messages: ChatMessage[],
  signal?: AbortSignal,
  options: ChatSendOptions = {},
): Promise<ChatReply> {
  const headers = await authHeaders()
  const maxTokens = options.maxTokens
  const temperature = options.temperature
  let res: Response
  try {
    res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({
        messages: trimHistory(messages),
        ...(options.model ? { model: options.model } : {}),
        ...(typeof maxTokens === 'number' ? { max_tokens: maxTokens } : {}),
        ...(typeof temperature === 'number' ? { temperature } : {}),
      }),
      signal,
    })
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError') throw new ChatError('Stopped.')
    throw new ChatError('The chat service could not be reached. Check your connection and try again.')
  }
  const data = await res.json().catch(() => null)
  if (!res.ok || !data || typeof data.reply !== 'string') {
    const fallback = res.status === 429 ? 'Too many messages right now. Wait a moment and try again.' : 'The chat could not answer this message.'
    throw new ChatError(apiErrorDetail(data, (data && typeof data.error === 'string' && data.error) || fallback), res.status)
  }
  return {
    reply: data.reply,
    model: data.model,
    route: data.route,
    routeLabel: data.route_label,
    usage: {
      promptTokens: data.usage?.prompt_tokens ?? 0,
      completionTokens: data.usage?.completion_tokens ?? 0,
      totalTokens: data.usage?.total_tokens ?? 0,
    },
  }
}
