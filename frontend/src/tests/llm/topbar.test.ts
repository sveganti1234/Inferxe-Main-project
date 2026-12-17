import { describe, expect, it } from 'vitest'
import { crumbForPath } from '../../features/llm/shell/LlmTopbar'

describe('LLM portal topbar crumbs', () => {
  it('maps portal pages to group + label', () => {
    expect(crumbForPath('/llm')).toEqual({ group: 'Browse', label: 'Overview' })
    expect(crumbForPath('/llm/models')).toEqual({ group: 'Browse', label: 'LLM Catalog' })
    expect(crumbForPath('/llm/wishlist')).toEqual({ group: 'Browse', label: 'Wishlist' })
    expect(crumbForPath('/llm/playground')).toEqual({ group: 'Browse', label: 'Playground' })
    expect(crumbForPath('/llm/settings')).toEqual({ group: 'Account', label: 'Settings & Account' })
    expect(crumbForPath('/llm/notifications')).toEqual({ group: 'Account', label: 'Notifications' })
  })
})
