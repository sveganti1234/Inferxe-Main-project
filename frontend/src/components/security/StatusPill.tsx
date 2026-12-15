import { SECURITY_STATUS_LABEL, type SecurityStatus } from '../../data/content'

export function StatusPill({ status }: { status: SecurityStatus }) {
  return <span className={`sec-status sec-status--${status}`}>{SECURITY_STATUS_LABEL[status]}</span>
}
