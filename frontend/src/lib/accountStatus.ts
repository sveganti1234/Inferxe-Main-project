/**
 * Customer account status (profiles.status), shared by Customer Management and the User Directory so both pages
 * show the same label, badge and filters. Mirrors backend/lib/accountStatus.js: a value outside the four stored
 * statuses is 'unknown', never shown as Active. Activity status (Online / Active / Inactive after 5 days) is a
 * separate idea and is not handled here.
 */
export const ACCOUNT_STATUSES = ['active', 'inactive', 'pending', 'suspended'] as const
export type StoredAccountStatus = (typeof ACCOUNT_STATUSES)[number]
export type AccountStatusValue = StoredAccountStatus | 'unknown'

export const ACCOUNT_STATUS_LABELS: Record<AccountStatusValue, string> = {
  active: 'Active',
  inactive: 'Inactive',
  pending: 'Pending',
  suspended: 'Suspended',
  unknown: 'Unknown',
}

export function toAccountStatus(raw: unknown): AccountStatusValue {
  return (ACCOUNT_STATUSES as readonly unknown[]).includes(raw) ? (raw as StoredAccountStatus) : 'unknown'
}
