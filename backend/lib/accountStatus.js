/**
 * Customer account status, shared by Customer Management and the User Directory.
 * Authoritative source: profiles.status (CHECK constraint: active | inactive | pending | suspended), shown as stored.
 * Anything else (a value outside the constraint, null) is 'unknown', never silently 'active'.
 * Not to be confused with activity status (Online / Active / Inactive after 5 days without activity), which
 * Customer Management derives from presence timestamps.
 */
export const ACCOUNT_STATUSES = Object.freeze(['active', 'inactive', 'pending', 'suspended'])

export function toAccountStatus(raw) {
  return ACCOUNT_STATUSES.includes(raw) ? raw : 'unknown'
}
