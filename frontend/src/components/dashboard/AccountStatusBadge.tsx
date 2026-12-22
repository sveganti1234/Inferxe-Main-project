import { ACCOUNT_STATUS_LABELS, toAccountStatus } from '../../lib/accountStatus'

/** The one account-status badge used by Customer Management and the User Directory. */
export function AccountStatusBadge({ status }: { status: unknown }) {
  const value = toAccountStatus(status)
  return (
    <span className={`dash-status-dot dash-status-dot--${value}`} data-account-status={value}>
      {ACCOUNT_STATUS_LABELS[value]}
    </span>
  )
}
