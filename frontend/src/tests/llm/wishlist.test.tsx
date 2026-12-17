import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { LlmWishlistProvider } from '../../features/llm/data/LlmWishlistContext'
import type { LlmWishlistDraft, LlmWishlistItem } from '../../features/llm/data/wishlistClient'
import {
  fetchLlmWishlist,
  removeLlmWishlistItem,
  saveLlmWishlistItem,
} from '../../features/llm/data/wishlistClient'
import { ModelWishlistButton } from '../../features/llm/components/ModelWishlistButton'
import WishlistPage from '../../features/llm/pages/WishlistPage'
import { LlmTopbar } from '../../features/llm/shell/LlmTopbar'

vi.mock('../../features/llm/data/wishlistClient', () => ({
  fetchLlmWishlist: vi.fn(),
  removeLlmWishlistItem: vi.fn(),
  saveLlmWishlistItem: vi.fn(),
}))

const draft: LlmWishlistDraft = {
  modelId: 'qwen2.5-7b',
  modelName: 'Qwen2.5 7B Instruct',
  provider: 'Qwen',
  playgroundModelId: null,
}
const saved: LlmWishlistItem = { ...draft, createdAt: '2026-12-15T00:00:00Z' }

let root: Root | null = null
let host: HTMLDivElement
const flush = async () => {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

async function render(element: React.ReactNode) {
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(
      <MemoryRouter>
        <LlmWishlistProvider userId="customer-1">{element}</LlmWishlistProvider>
      </MemoryRouter>,
    )
  })
  await flush()
}

beforeEach(() => {
  vi.mocked(fetchLlmWishlist).mockResolvedValue([])
  vi.mocked(saveLlmWishlistItem).mockResolvedValue(saved)
  vi.mocked(removeLlmWishlistItem).mockResolvedValue()
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
  vi.clearAllMocks()
})

describe('LLM model wishlist', () => {
  it('saves and removes a model from its card and updates the topbar count', async () => {
    await render(
      <>
        <ModelWishlistButton item={draft} />
        <LlmTopbar
          displayName="Ada"
          email="ada@example.test"
          initials="A"
          theme="forest"
          onToggleTheme={() => {}}
          onToggleNav={() => {}}
          navCollapsed={false}
          onSignOut={() => {}}
        />
      </>,
    )

    const add = host.querySelector<HTMLButtonElement>('[aria-label="Add Qwen2.5 7B Instruct to wishlist"]')!
    await act(async () => add.click())
    await flush()
    expect(saveLlmWishlistItem).toHaveBeenCalledWith(draft)
    expect(host.querySelector<HTMLButtonElement>('[aria-label="Remove Qwen2.5 7B Instruct from wishlist"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('a[href="/llm/wishlist"] .cx-iconbtn__count')?.textContent).toBe('1')

    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Remove Qwen2.5 7B Instruct from wishlist"]')!.click())
    await flush()
    expect(removeLlmWishlistItem).toHaveBeenCalledWith(draft.modelId)
    expect(host.querySelector('a[href="/llm/wishlist"] .cx-iconbtn__count')).toBeNull()
  })

  it('shows the signed-in customer’s saved models on the wishlist page', async () => {
    vi.mocked(fetchLlmWishlist).mockResolvedValue([saved])
    await render(<WishlistPage />)

    expect(host.textContent).toContain('Qwen2.5 7B Instruct')
    expect(host.textContent).toContain('Qwen')
    expect(host.querySelector('a[href="/llm/models/qwen2.5-7b"]')?.textContent).toContain('Details')
  })
})
