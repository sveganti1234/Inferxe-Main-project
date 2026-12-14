/**
 * llmService.ts
 * ==============
 * Service client connecting the Inferxe Chatbot to the fine-tuned model via Ollama.
 * 
 * Features:
 * - Active Model: "inferxe-qwen-ft" (fine-tuned model)
 * - Rollback Model: "inferxe-assistant" (original model)
 * - Strict domain boundary & intent gatekeeper
 * - Graceful fallback to deterministic local engine if Ollama is unreachable
 * - Zero exposure of internal paths or credentials
 */

import { RAG_CHAT_ENDPOINT } from './apiConfig'
import { ensureFreshSession } from './authStore'
import { sessionAuthHeaders } from './sessionAuth'
import { normalizeQueryTypos } from './typoNormalizer'

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

const RAG_TIMEOUT_MS = 25000

export const INFERXE_SYSTEM_PROMPT = `You are the Inferxe AI Assistant for inferxe.com—a unified GPU control plane ("One API, many GPU providers") that routes AI workloads across GPU clouds based on compatibility, cost, and measured performance.

COMMUNICATION RULES:
1. Answer the user's exact question in the very first sentence. Never dodge a simple question with a sales pitch or technical buzzwords.
2. Match response length to the question:
   - Greetings ("hi", "hello"): Reply in 1–2 short, friendly sentences. Do not list every platform feature.
   - Simple "how-to" or account questions (login, billing, API keys): Give brief, direct steps.
   - Technical/pricing questions: Use clear bullet points or compact tables with exact numbers.
3. No filler openers or closers: Never start with "Hello! I am the Inferxe AI Assistant. I can assist you with..." and never end with generic pitch paragraphs unless relevant.
4. Honesty over guessing: If a specific page URL, account action, or pricing figure is not in your verified knowledge base, state clearly what you do know and direct the user to https://inferxe.com or support@inferxe.com—never invent technical details to fill space.`

export const OUT_OF_SCOPE_REFUSAL =
  'I can only answer questions related to GPU infrastructure, hardware specifications, cloud pricing, and verified Inferxe website features. I cannot assist with topics outside this scope.'

export const INSUFFICIENT_INFO_REFUSAL =
  "I can only answer questions related to GPU infrastructure, hardware specifications, cloud pricing, and verified Inferxe website features. I couldn't find verified information about that in the available documentation, so I don't want to guess."

/**
 * Validates whether the user query is strictly within the allowed GPU and Inferxe domains.
 */
export function checkDomainGatekeeper(query: string): 'allowed' | 'out_of_scope' | 'greeting' {
  const q = normalizeQueryTypos(query).toLowerCase().trim()

  // 1. Casual Chat & Greetings (anchored so requests like "help me check my gpu order" are not swallowed)
  if (
    /^(h+i+|h+e+y+|h+e+l+l+o+|greetings|howdy|sup|good\s+(morning|afternoon|evening)|namaste)(!|\.|\?|\s)*$/i.test(q) ||
    /^(how are you|how is it going|who are you|what can you do|what is your name|can you help|help me|need help|assist me)[\s?!.]*$/i.test(q) ||
    /^(help|hello|hi|hey|test)[\s?!.]*$/i.test(q)
  ) {
    return 'greeting'
  }

  // 2. Explicit Out-of-Scope Triggers (strict non-tech/non-computing topics)
  // Note: avoid blocking bare "history" because customer portal queries ask about purchase/order/usage/payment/reward history.
  if (
    /\b(bake|cake|recipe|cook|cooking|weather|chocolate|pasta|pizza|dinner|sports|cricket|football|movie|song|poem|joke|politician|president|minister|election|(?:world|ancient|medieval|indian|european|american)\s+history|biology|chemistry|calculus|medical|doctor|sore throat|fever)\b/i.test(q) ||
    /\b(write (a|an|me|some)?\s*(unrelated|python script about cooking|poem|joke))\b/i.test(q)
  ) {
    return 'out_of_scope'
  }

  // 3. Allowed Domain Whitelist
  const isGpuOrPlatform =
    /\b(gpu|gpus|nvidia|h100|h200|l40s|l40|l4|a100|a30|a6000|b200|rtx|blackwell|hopper|ada|ampere|vram|memory|bandwidth|tensor|cuda|tflops|tops|tdp|nvlink|pcie|sxm)\b/i.test(q) ||
    /\b(llama|qwen|mistral|mixtral|gemma|deepseek|nemotron|gpt|claude|gemini|openai|model|models|weights|kv\s*cache|context|vllm|docker|token|tokens|prompt|completion|quantization|quantized|awq|gptq|fp8|fp16|bf16|throughput|latency|ttft)\b/i.test(q) ||
    /\b(jarvislabs|jarvis|e2e|yotta|cyfuture|runpod|lambda|vast|aws|azure|gcp|price|pricing|rate|rates|cost|costs|hourly|spot|on-demand|inr|usd|rupee|₹|\$|wallet|bill|billing|budget|quota|payment|payments|pay|paid|topup|top-up|upi|card|cards|money|funds?|credits?|deposit|balance|burn|burn\s*rate)\b/i.test(q) ||
    /\b(inferxe|platform|website|site|web\s*page|company|about|service|services|feature|features|marketplace|catalog|catalogue|dashboard|workspace|portal|kanban|board|tasks?|todo|deploy|deployment|deployments|instance|instances|reservation|reserve|reserved|rent|rental|order|orders|purchase|purchases|purchased|bought|checkout|cancel|cancelled|cancellation|invoice|invoices|sovereign|india|noida|mumbai|dpdp|compliance|residency|api|sdk|key|keys|auth|login|signup|register|sign-in|sign-up|account|contact|support|solutions?|roadmap|legal|terms|security|team)\b/i.test(q) ||
    /\b(transactions?|txns?|refund|refunded|refunds|debit|debits|pending|failed|completed|archived|status|recent|active|history|hours?|uptime|runtime|spend|spent|spending|used|month|monthly)\b/i.test(q) ||
    /\b(coupons?|discounts?|promo|promotions?|offers?|redeem|redeemed|redemption|referrals?|points?|creator|trial|rewards?)\b/i.test(q) ||
    /\b(legal|terms|privacy|cookies?|rules?|polic(?:y|ies)|acceptable\s+use|disclaimer|sla|unlawful|abuse|trademarks?|rate\s*limits?|delete|guide|started|getting\s+started|properly|use\s+this|using\s+this)\b/i.test(q) ||
    /\b(playground|chat|routing|route|routes|publisher|fine[- ]?tuning|secrets?|audit\s*logs?|usage|analytics|storage|volume|volumes|ssh|notebook|notebooks|docs|documentation|quick\s*start|notifications?|settings?|profile|wishlist)\b/i.test(q) ||
    /\b(sizing|calculate|calculator|recommend|recommendation|spec|specs|specification|benchmark|benchmarks|how\s+to|how\s+it\s+works|what\s+does\s+this|tell\s+me\s+about|what\s+is|explain|overview|sahith|project|work|done|answer|questions?|chatbot|assistant)\b/i.test(q)

  return isGpuOrPlatform ? 'allowed' : 'out_of_scope'
}

export const AI_SERVICE_UNAVAILABLE_MESSAGE =
  'The AI service is temporarily unavailable. Please try again later.'

/**
 * Source citation metadata returned by the RAG backend.
 */
export interface SourceReference {
  title: string
  link?: string
  snippet?: string
  sourceName?: string
  category?: string
}

export const RAG_BACKEND_ENDPOINT = RAG_CHAT_ENDPOINT

/**
 * Queries the FastAPI RAG pipeline backed by ChromaDB vector search and local dataset grounding.
 */
export async function queryFineTunedModel(
  userQuery: string,
  history: ChatMessage[] = [],
  context: { userRole?: string; currentPath?: string; sessionId?: string } = {}
): Promise<{
  text: string
  modelUsed: string
  isFallback: boolean
  isUnavailable?: boolean
  isRefusal?: boolean
  policy?: string
  sources?: SourceReference[]
}> {
  // 1. Enforce Domain Gatekeeper (Fast pre-check)
  const domainStatus = checkDomainGatekeeper(userQuery)
  if (domainStatus === 'out_of_scope') {
    return {
      text: OUT_OF_SCOPE_REFUSAL,
      modelUsed: 'domain-guardrail-gatekeeper',
      isFallback: false,
    }
  }

  // 2. Primary RAG Pipeline Call to FastAPI Backend (/api/chat -> Port 8002 -> Port 8001)
  const ragController = new AbortController()
  const ragTimeout = setTimeout(() => ragController.abort(), RAG_TIMEOUT_MS)

  try {
    const token = (await ensureFreshSession())?.token
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    if (token) {
      Object.assign(headers, sessionAuthHeaders(token))
    }

    const ragResponse = await fetch(RAG_CHAT_ENDPOINT, {
      method: 'POST',
      headers,
      credentials: 'same-origin',
      body: JSON.stringify({
        message: userQuery,
        conversation_history: history.slice(-4),
        temperature: 0.2,
        user_role: context.userRole || 'guest',
        current_path: context.currentPath || '/',
        ...(context.sessionId ? { session_id: context.sessionId } : {}),
      }),
      signal: ragController.signal,
    })

    if (ragResponse.ok) {
      const ragData = await ragResponse.json()
      const respStatus = typeof ragData?.status === 'string' ? ragData.status : ''
      if (respStatus === 'llm_unavailable' || respStatus === 'rag_unavailable') {
        return {
          text:
            typeof ragData?.response === 'string' && ragData.response.trim()
              ? ragData.response.trim()
              : AI_SERVICE_UNAVAILABLE_MESSAGE,
          modelUsed: 'service-unavailable',
          isFallback: false,
          isUnavailable: true,
        }
      }
      if (ragData && typeof ragData.response === 'string' && ragData.response.trim()) {
        const seenSources = new Set<string>()
        const mappedSources: SourceReference[] = []
        if (Array.isArray(ragData.sources)) {
          for (const s of ragData.sources as Record<string, unknown>[]) {
            const rawRoute = typeof s?.route === 'string' ? s.route.trim() : ''
            const rawSourceFile = typeof s?.source_file === 'string' ? s.source_file.trim() : ''
            const validLink =
              rawRoute.startsWith('/') || /^https?:\/\//i.test(rawRoute)
                ? rawRoute
                : /^https?:\/\//i.test(rawSourceFile)
                  ? rawSourceFile
                  : undefined
            const rawTitle =
              typeof s?.title === 'string' && s.title.trim()
                ? s.title.trim()
                : rawSourceFile || 'Verified Documentation'
            const category = typeof s?.category === 'string' && s.category.trim() ? s.category.trim() : undefined
            const sourceName = rawSourceFile && !/^https?:\/\//i.test(rawSourceFile) ? rawSourceFile : undefined
            const dedupKey = `${rawTitle.toLowerCase()}|${validLink || ''}|${sourceName || ''}`
            if (seenSources.has(dedupKey)) continue
            seenSources.add(dedupKey)
            mappedSources.push({
              title: rawTitle,
              ...(validLink ? { link: validLink } : {}),
              ...(sourceName ? { sourceName } : {}),
              ...(category ? { category } : {}),
              snippet: category ? `Category: ${category}` : undefined,
            })
          }
        }

        return {
          text: ragData.response.trim(),
          modelUsed: 'inferxe-rag-chroma',
          isFallback: false,
          isRefusal: Boolean(ragData.is_refusal),
          policy: typeof ragData.policy === 'string' ? ragData.policy : undefined,
          sources: mappedSources.length > 0 ? mappedSources : undefined,
        }
      }
    }

    if (ragResponse.status === 401 || ragResponse.status === 403) {
      return {
        text: 'Authentication is required for signed-in workspace chat. Please sign in at /login.',
        modelUsed: 'auth-required',
        isFallback: false,
        isUnavailable: true,
      }
    }
  } catch {
    // Backend unreachable or aborted; return explicit unavailable marker so UI never fakes AI output.
  } finally {
    clearTimeout(ragTimeout)
  }

  return {
    text: AI_SERVICE_UNAVAILABLE_MESSAGE,
    modelUsed: 'service-unavailable',
    isFallback: true,
    isUnavailable: true,
  }
}
