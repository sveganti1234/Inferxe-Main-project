import type { NotificationItem, NotificationPortal } from './types'

const LLM_PREFIXES = [
  'LLM_',
  'INFERENCE_',
  'MODEL_',
  'PLAN_',
  'QUOTA_',
  'LIMIT_',
  'TIER_',
  'WALLET_',
  'PAYMENT_',
  'REFUND_',
]

export function normalizeNotificationPortal(portal?: NotificationPortal | null): 'gpu' | 'llm' | null {
  if (portal === 'gpu' || portal === 'llm') return portal
  return null
}

function classifySecurityKeyPortal(titleLower: string, meta: Record<string, unknown>): 'gpu' | 'llm' | 'gpu_legacy' {
  const credType = typeof meta.credential_type === 'string' ? meta.credential_type.trim().toLowerCase() : ''
  const portalTag = typeof meta.portal === 'string' ? meta.portal.trim().toLowerCase() : ''
  if (credType === 'ssh_key' || portalTag === 'gpu') return 'gpu'
  if (credType === 'llm_api_key' || portalTag === 'llm') return 'llm'
  if (titleLower.startsWith('ssh key') || 'ssh_key_id' in meta || 'fingerprint' in meta) return 'gpu'
  if (titleLower.startsWith('api key') || 'key_prefix' in meta) return 'llm'
  return 'gpu_legacy'
}

/** Mirrors backend portal visibility rules as a defensive display guard. */
export function isNotificationVisibleInPortal(
  item: Pick<NotificationItem, 'notification_type' | 'title' | 'metadata'>,
  portal?: NotificationPortal | null,
): boolean {
  const scope = normalizeNotificationPortal(portal)
  if (!scope) return true

  const nType = (item.notification_type ?? '').trim().toUpperCase()
  const title = (item.title ?? '').trim().toLowerCase()
  const meta = item.metadata && typeof item.metadata === 'object' ? item.metadata : {}
  const portalTag = typeof meta.portal === 'string' ? meta.portal.trim().toLowerCase() : ''
  const credType = typeof meta.credential_type === 'string' ? meta.credential_type.trim().toLowerCase() : ''

  if (scope === 'gpu') {
    if (
      nType.startsWith('LLM_') ||
      nType.startsWith('INFERENCE_') ||
      portalTag === 'llm' ||
      credType === 'llm_api_key'
    ) {
      return false
    }
    if (nType === 'SECURITY_KEY') {
      return classifySecurityKeyPortal(title, meta) !== 'llm'
    }
    return true
  }

  if (LLM_PREFIXES.some((p) => nType.startsWith(p)) || nType === 'LOW_WALLET_BALANCE') {
    return true
  }
  if (nType === 'SECURITY_KEY') {
    return classifySecurityKeyPortal(title, meta) === 'llm'
  }
  if (nType === 'GPU_DEPLOYMENT' || nType === 'GPU_DEPLOYMENT_FAILED') {
    return portalTag === 'llm' || (typeof meta.llm_model === 'string' && meta.llm_model.trim().length > 0)
  }
  return false
}
