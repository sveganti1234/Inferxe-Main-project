import { CustomerApiError, customerRequest, defaultMessage } from '../../customer/data/http'

export interface LlmWishlistItem {
  modelId: string
  modelName: string
  provider: string
  playgroundModelId: string | null
  createdAt: string
}

export type LlmWishlistDraft = Omit<LlmWishlistItem, 'createdAt'>

interface WishlistItemResponse {
  model_id?: unknown
  model_name?: unknown
  provider?: unknown
  playground_model_id?: unknown
  created_at?: unknown
}

function parseItem(value: unknown): LlmWishlistItem {
  if (
    !value ||
    typeof value !== 'object' ||
    typeof (value as WishlistItemResponse).model_id !== 'string' ||
    typeof (value as WishlistItemResponse).model_name !== 'string' ||
    typeof (value as WishlistItemResponse).provider !== 'string' ||
    typeof (value as WishlistItemResponse).created_at !== 'string' ||
    ((value as WishlistItemResponse).playground_model_id != null &&
      typeof (value as WishlistItemResponse).playground_model_id !== 'string')
  ) {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }
  const item = value as WishlistItemResponse
  return {
    modelId: item.model_id as string,
    modelName: item.model_name as string,
    provider: item.provider as string,
    playgroundModelId: typeof item.playground_model_id === 'string' ? item.playground_model_id : null,
    createdAt: item.created_at as string,
  }
}

export async function fetchLlmWishlist(signal?: AbortSignal): Promise<LlmWishlistItem[]> {
  const response = await customerRequest<{ items?: unknown }>('/api/customer/llm-wishlist', { signal })
  if (!Array.isArray(response.items)) {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }
  return response.items.map(parseItem)
}

export async function saveLlmWishlistItem(item: LlmWishlistDraft): Promise<LlmWishlistItem> {
  const response = await customerRequest<{ item?: unknown }>('/api/customer/llm-wishlist', {
    method: 'POST',
    body: {
      model_id: item.modelId,
      model_name: item.modelName,
      provider: item.provider,
      playground_model_id: item.playgroundModelId,
    },
  })
  return parseItem(response.item)
}

export async function removeLlmWishlistItem(modelId: string): Promise<void> {
  await customerRequest(`/api/customer/llm-wishlist/${encodeURIComponent(modelId)}`, { method: 'DELETE' })
}
