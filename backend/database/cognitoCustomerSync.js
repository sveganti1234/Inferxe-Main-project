/**
 * Admin "Sync Cognito": create a Supabase profile for every Cognito user who has none yet (signed up, never
 * signed in to the console). Existing profiles are never modified (names, organizations and statuses stay as
 * customers and administrators set them). Only confirmed, enabled users with a verified email are synced; an
 * email that already belongs to another profile is counted as a conflict, never re-linked.
 *
 * Needs COGNITO_USER_POOL_ID, a region (AWS_REGION / COGNITO_REGION) and AWS credentials from the default
 * provider chain with cognito-idp:ListUsers on that pool. Missing configuration is a 503, never a silent 0.
 */
import { CognitoIdentityProviderClient, ListUsersCommand } from '@aws-sdk/client-cognito-identity-provider'
import { createDirectoryCustomerProfile, findExistingProfileIds, auditAdminEvent } from './supabaseCustomerService.js'

const PAGE_SIZE = 60 // ListUsers maximum
const MAX_USERS = 20000 // shortcut: one request walks the whole pool; move to a background job beyond this size

function syncError(message, statusCode, code) {
  return Object.assign(new Error(message), { statusCode, code })
}

export function cognitoSyncConfig(env = process.env) {
  const userPoolId = String(env.COGNITO_USER_POOL_ID || '').trim()
  const region = String(env.AWS_REGION || env.AWS_COGNITO_REGION || env.COGNITO_REGION || userPoolId.split('_')[0] || '').trim()
  if (!userPoolId || !region) {
    throw syncError('Cognito sync is not configured: COGNITO_USER_POOL_ID and a region are required.', 503, 'COGNITO_SYNC_NOT_CONFIGURED')
  }
  return { userPoolId, region }
}

const attr = (user, name) => user.Attributes?.find((a) => a.Name === name)?.Value ?? null

/** Every user in the pool (paged), as plain identity records. */
export async function listCognitoUsers({ client, userPoolId }) {
  const users = []
  let token
  do {
    let page
    try {
      page = await client.send(new ListUsersCommand({ UserPoolId: userPoolId, Limit: PAGE_SIZE, PaginationToken: token }))
    } catch (err) {
      const name = err?.name || ''
      if (name === 'CredentialsProviderError' || /credential/i.test(err?.message || '')) {
        throw syncError('Cognito sync is not configured: no AWS credentials are available to the backend.', 503, 'COGNITO_SYNC_NO_CREDENTIALS')
      }
      if (name === 'AccessDeniedException' || name === 'NotAuthorizedException') {
        throw syncError('The backend AWS credentials are not allowed to list Cognito users (cognito-idp:ListUsers).', 503, 'COGNITO_SYNC_ACCESS_DENIED')
      }
      if (name === 'ResourceNotFoundException') {
        throw syncError('The configured Cognito user pool was not found.', 503, 'COGNITO_SYNC_POOL_NOT_FOUND')
      }
      throw syncError(`Cognito could not be read: ${name || 'request failed'}.`, 502, 'COGNITO_SYNC_FAILED')
    }
    for (const u of page.Users || []) {
      users.push({
        sub: attr(u, 'sub'),
        email: attr(u, 'email'),
        email_verified: attr(u, 'email_verified') === 'true',
        name: attr(u, 'name') || [attr(u, 'given_name'), attr(u, 'family_name')].filter(Boolean).join(' ') || null,
        phone_number: attr(u, 'phone_number'),
        status: u.UserStatus || null,
        enabled: u.Enabled !== false,
      })
    }
    token = page.PaginationToken
    if (users.length >= MAX_USERS && token) {
      throw syncError(`The user pool has more than ${MAX_USERS} users; sync them with a background job instead.`, 413, 'COGNITO_SYNC_TOO_LARGE')
    }
  } while (token)
  return users
}

/**
 * Create the missing profiles. `listUsers` and `createProfile` are injectable for tests.
 * Returns counts only (no emails or names), and records one audit_logs row per run.
 */
export async function syncCognitoCustomers({
  adminEmail = null,
  env = process.env,
  client,
  listUsers = (cfg) => listCognitoUsers(cfg),
  existingIds = findExistingProfileIds,
  createProfile = createDirectoryCustomerProfile,
  audit = auditAdminEvent,
} = {}) {
  const { userPoolId, region } = cognitoSyncConfig(env)
  const users = await listUsers({ client: client || new CognitoIdentityProviderClient({ region }), userPoolId })

  const eligible = users.filter((u) => u.sub && u.email && u.email_verified && u.enabled && u.status === 'CONFIRMED')
  const present = await existingIds(eligible.map((u) => u.sub))
  const missing = eligible.filter((u) => !present.has(u.sub))

  let created = 0
  let conflicts = 0
  let failed = 0
  for (const u of missing) {
    try {
      await createProfile({ cognito_sub: u.sub, email: u.email, full_name: u.name, phone_number: u.phone_number })
      created += 1
    } catch (err) {
      if (err?.code === 'PROFILE_LINK_REFUSED') conflicts += 1
      else failed += 1
    }
  }

  const result = {
    syncedCount: users.length,
    eligibleCount: eligible.length,
    existingCount: eligible.length - missing.length,
    newCount: created,
    skippedCount: users.length - eligible.length,
    conflictCount: conflicts,
    failedCount: failed,
  }
  await audit({ action: 'admin.customers.cognito_synced', targetType: 'profile', targetId: null, details: { ...result, administrator_email: adminEmail } })
  return result
}
