/**
 * Shared Provider Management nav for Admin and Super Admin.
 * Both roles use the same MarketplaceWorkspace pages under AdminShell —
 * keep this list as the single source so the two shells cannot drift.
 */
export const ADMIN_PROVIDER_NAV = [
  { label: 'Provider Overview', to: '/dashboard/provider' },
  { label: 'GPU Listings', to: '/dashboard/provider/listings' },
  { label: 'Capacity & Health', to: '/dashboard/provider/capacity' },
  { label: 'Workloads', to: '/dashboard/provider/workloads' },
  { label: 'Provider Analytics', to: '/dashboard/provider/analytics' },
  { label: 'Earnings & Payouts', to: '/dashboard/provider/earnings' },
  { label: 'Provider Profile', to: '/dashboard/provider/profile' },
] as const

export type AdminProviderNavItem = (typeof ADMIN_PROVIDER_NAV)[number]
