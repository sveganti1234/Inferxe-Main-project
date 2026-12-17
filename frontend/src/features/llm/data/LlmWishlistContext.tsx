import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  fetchLlmWishlist,
  removeLlmWishlistItem,
  saveLlmWishlistItem,
  type LlmWishlistDraft,
  type LlmWishlistItem,
} from './wishlistClient'

interface LlmWishlistContextValue {
  items: LlmWishlistItem[]
  loading: boolean
  error: string | null
  pendingIds: ReadonlySet<string>
  refresh: () => void
  toggle: (item: LlmWishlistDraft) => Promise<void>
}

const LlmWishlistContext = createContext<LlmWishlistContextValue | null>(null)

export function LlmWishlistProvider({ userId, children }: { userId: string | null; children: ReactNode }) {
  const [items, setItems] = useState<LlmWishlistItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [pendingIds, setPendingIds] = useState<Set<string>>(() => new Set())
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    if (!userId) {
      setItems([])
      setLoading(false)
      setError('Sign in to view and save models to your wishlist.')
      return () => controller.abort()
    }

    setLoading(true)
    setError(null)
    fetchLlmWishlist(controller.signal)
      .then((saved) => setItems(saved))
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : 'Could not load your wishlist.')
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [reloadKey, userId])

  const refresh = useCallback(() => setReloadKey((key) => key + 1), [])

  const toggle = useCallback(
    async (item: LlmWishlistDraft) => {
      if (!userId) {
        setError('Sign in to save models to your wishlist.')
        return
      }
      if (pendingIds.has(item.modelId)) return

      setPendingIds((current) => new Set(current).add(item.modelId))
      setError(null)
      try {
        if (items.some((saved) => saved.modelId === item.modelId)) {
          await removeLlmWishlistItem(item.modelId)
          setItems((current) => current.filter((saved) => saved.modelId !== item.modelId))
        } else {
          const saved = await saveLlmWishlistItem(item)
          setItems((current) => [saved, ...current.filter((entry) => entry.modelId !== saved.modelId)])
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : 'Could not update your wishlist.')
      } finally {
        setPendingIds((current) => {
          const next = new Set(current)
          next.delete(item.modelId)
          return next
        })
      }
    },
    [items, pendingIds, userId],
  )

  const value = useMemo(
    () => ({ items, loading, error, pendingIds, refresh, toggle }),
    [items, loading, error, pendingIds, refresh, toggle],
  )
  return <LlmWishlistContext.Provider value={value}>{children}</LlmWishlistContext.Provider>
}

export function useLlmWishlist(): LlmWishlistContextValue {
  const context = useContext(LlmWishlistContext)
  if (!context) throw new Error('useLlmWishlist must be used within LlmWishlistProvider.')
  return context
}
