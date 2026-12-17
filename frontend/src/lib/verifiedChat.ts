/**
 * verifiedChat.ts
 * ===============
 * The chat widget's only answer path. Every message except a plain greeting goes to the backend (/api/chat), which
 * applies the privacy, prompt-injection and secret checks and answers from its knowledge base (verified documentation
 * with RAG_KNOWLEDGE_BASE=v2), or says it cannot. The widget has no hardcoded product answers, client-side domain
 * gate or browser-to-Ollama fallback, so nothing bypasses those safeguards. (VITE_CHATBOT_VERIFIED_KB is no longer
 * read: this path is always on.)
 */

import { RAG_CHAT_ENDPOINT } from './apiConfig'
import { ensureFreshSession } from './authStore'
import { sessionAuthHeaders } from './sessionAuth'

/** Only these are answered locally: a whole message that is just a greeting or "what can you do". */
const PLAIN_GREETING =
  /^(h+i+|h+e+y+|h+e+l+l+o+|hiya|greetings|good\s+(morning|afternoon|evening)|namaste|thanks|thank\s+you|who\s+are\s+you|what\s+can\s+you\s+do|help)[\s!.?,]*$/i

export const VERIFIED_GREETING =
  "Hi! I'm the Inferxe AI Assistant. I can help you explore LLM models and GPU memory sizing, the Inference API " +
  "and Playground, GPU specs and reference pricing, or general AI and GPU concepts. What would you like to explore?"

export const ASSISTANT_UNAVAILABLE =
  "I can't reach the Inferxe assistant right now, so I won't guess. Please try again in a moment, or browse the docs (/docs)."

/** The backend may retry a cold embedding model and fall back between LLMs; leave it room before giving up. */
export const VERIFIED_CHAT_TIMEOUT_MS = 90_000

export interface VerifiedChatTurn {
  role: 'user' | 'assistant'
  content: string
}

export interface VerifiedChatContext {
  userRole: string
  currentPath: string
}

export interface VerifiedChatResult {
  text: string
  /** Backend status (success, refusal_insufficient_evidence, live_data_unavailable, ...), or a local one. */
  status: string
  sources: { source_file?: string; category?: string }[]
  /** The server's conversation session, to send with the next message (absent when continuity is off). */
  session?: { sessionId: string; token: string; expiresAt: number }
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

export interface VerifiedChatOptions {
  fetchImpl?: FetchLike
  endpoint?: string
  timeoutMs?: number
  /** Continue this server session (id + signed token from the previous reply). */
  session?: { sessionId: string; token: string } | null
  /** Delay before the single connection-level retry (tests shorten it). */
  retryBackoffMs?: number
}

export function isPlainGreeting(text: string): boolean {
  return PLAIN_GREETING.test(text.trim())
}

/** What the user sees when no answer arrives, by cause (the backend's own wording is used for sign-in problems). */
export const CHAT_ERRORS = {
  backendDown:
    "The Inferxe assistant isn't reachable right now (the service may be restarting). Please try again in a minute, or browse the docs (/docs).",
  timeout: 'The assistant took too long to answer, so I stopped waiting. Please try again in a moment.',
  tooLarge: 'That message is too long for the assistant. Please shorten it, or restart the conversation, and try again.',
  rateLimited: "You're sending messages faster than the assistant allows. Please wait a minute and try again.",
  busy: 'The assistant is busy right now. Please try again in a few seconds.',
  storage:
    "Your message wasn't answered because your conversation history couldn't be saved right now. Please try again shortly.",
  server: 'Something went wrong on our side while answering. Please try again; if it keeps happening, browse the docs (/docs).',
  auth: 'Please sign in again to continue this conversation.',
  invalidReply: "The assistant's reply couldn't be read. Please try again.",
} as const

/** One retry, only when the request never reached the chat service (connection refused, proxy with no backend). */
export const RETRY_BACKOFF_MS = 1500

type Failure = { status: string; text: string; connectionLevel: boolean }

function failure(status: string, text: string, connectionLevel = false): Failure {
  return { status, text, connectionLevel }
}

/** Classifies a non-2xx response. connectionLevel: the chat service itself did not answer (safe to retry). */
function classify(status: number, data: Record<string, unknown> | null): Failure {
  const detail = typeof data?.detail === 'string' ? data.detail : ''
  if (status === 401 || status === 403) return failure(`http_${status}`, detail || CHAT_ERRORS.auth)
  if (status === 413) return failure('http_413', CHAT_ERRORS.tooLarge)
  if (status === 429) return failure('http_429', CHAT_ERRORS.rateLimited)
  if (status === 503 && /busy/i.test(detail)) return failure('busy', CHAT_ERRORS.busy)
  if ((status === 503 || status === 500) && /history|storage|persist/i.test(detail)) return failure('storage_error', CHAT_ERRORS.storage)
  // A dev proxy (Vite) answers 500/502/504 with an empty body when nothing listens on the backend port; the Render
  // gateway answers 503 {ok: false, error: "Backend service is starting up ...", detail: <error code>}. FastAPI's own
  // errors are {detail: ...} and never carry ok: false.
  if ([500, 502, 503, 504].includes(status) && (data === null || data.ok === false)) {
    return failure('backend_unreachable', CHAT_ERRORS.backendDown, true)
  }
  return failure(`http_${status}`, CHAT_ERRORS.server)
}

function newRequestId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (c?.randomUUID) return c.randomUUID()
  return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('')
}

export async function askVerifiedAssistant(
  text: string,
  history: VerifiedChatTurn[],
  context: VerifiedChatContext,
  options: VerifiedChatOptions = {},
): Promise<VerifiedChatResult> {
  if (isPlainGreeting(text)) return { text: VERIFIED_GREETING, status: 'greeting', sources: [] }

  const fetchImpl = options.fetchImpl ?? (fetch as unknown as FetchLike)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? VERIFIED_CHAT_TIMEOUT_MS)
  // Same id on the retry: if the first attempt did reach the backend, the backend returns that answer instead of
  // processing (and storing) the message again.
  const requestId = newRequestId()
  const result = (f: Failure): VerifiedChatResult => ({ text: f.text, status: f.status, sources: [] })
  try {
    const token = (await ensureFreshSession())?.token
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...sessionAuthHeaders(token) }
    const body = JSON.stringify({
      message: text,
      conversation_history: history.slice(-4),
      user_role: context.userRole,
      current_path: context.currentPath,
      request_id: requestId,
      ...(options.session ? { session_id: options.session.sessionId, session_token: options.session.token } : {}),
    })
    let last: Failure = failure('backend_unreachable', CHAT_ERRORS.backendDown, true)
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) {
        await new Promise((r) => setTimeout(r, options.retryBackoffMs ?? RETRY_BACKOFF_MS))
        if (controller.signal.aborted) return result(failure('timeout', CHAT_ERRORS.timeout))
      }
      let res: Awaited<ReturnType<FetchLike>>
      try {
        res = await fetchImpl(options.endpoint ?? RAG_CHAT_ENDPOINT, { method: 'POST', headers, body, signal: controller.signal })
      } catch {
        if (controller.signal.aborted) return result(failure('timeout', CHAT_ERRORS.timeout))
        last = failure('backend_unreachable', CHAT_ERRORS.backendDown, true) // no response at all: never processed
        continue
      }
      const data = (await res.json().catch(() => null)) as {
        response?: unknown; status?: unknown; sources?: unknown; detail?: unknown; ok?: unknown
        session_id?: unknown; session_token?: unknown; session_expires_at?: unknown
      } | null
      if (!res.ok) {
        last = classify(res.status, data)
        if (last.connectionLevel) continue
        return result(last)
      }
      // A 2xx is never retried: the backend handled the message, even if its reply is unusable.
      if (!data || typeof data.response !== 'string' || !data.response.trim()) {
        return result(failure('invalid_response', CHAT_ERRORS.invalidReply))
      }
      return {
        text: data.response,
        status: typeof data.status === 'string' ? data.status : 'success',
        sources: Array.isArray(data.sources) ? (data.sources as VerifiedChatResult['sources']) : [],
        ...(typeof data.session_id === 'string' && typeof data.session_token === 'string' && typeof data.session_expires_at === 'number'
          ? { session: { sessionId: data.session_id, token: data.session_token, expiresAt: data.session_expires_at * 1000 } }
          : {}),
      }
    }
    return result(last)
  } catch {
    return result(controller.signal.aborted ? failure('timeout', CHAT_ERRORS.timeout) : failure('backend_unreachable', CHAT_ERRORS.backendDown))
  } finally {
    clearTimeout(timer)
  }
}
