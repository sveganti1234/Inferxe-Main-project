import { Heart } from 'lucide-react'
import { Button } from '../../customer/ui/primitives'
import { useLlmWishlist } from '../data/LlmWishlistContext'
import type { LlmWishlistDraft } from '../data/wishlistClient'

export function ModelWishlistButton({ item }: { item: LlmWishlistDraft }) {
  const { items, loading, error, pendingIds, toggle } = useLlmWishlist()
  const saved = items.some((entry) => entry.modelId === item.modelId)
  const pending = pendingIds.has(item.modelId)
  return (
    <Button
      variant={saved ? 'primary' : 'secondary'}
      size="sm"
      onClick={() => void toggle(item)}
      disabled={loading || Boolean(error) || pending}
      aria-pressed={saved}
      aria-label={saved ? `Remove ${item.modelName} from wishlist` : `Add ${item.modelName} to wishlist`}
      title={saved ? 'Remove from wishlist' : 'Add to wishlist'}
    >
      <Heart size={14} fill={saved ? 'currentColor' : 'none'} />
      {saved ? 'Wishlisted' : 'Wishlist'}
    </Button>
  )
}
