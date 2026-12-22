#!/usr/bin/env node
/**
 * Controlled Interactive Super Admin Provisioning Utility
 * ========================================================
 * Safely creates the single canonical Super Admin account in the active Supabase
 * database configured in `backend/.env` / `.env`:
 *   ID:    d9a494cb-1e8d-4bca-8142-19687fa9138b
 *   Email: admin@inferxe.com
 *   Role:  superadmin
 *   State: active
 *
 * Security guarantees:
 * - Prompts for password & confirmation via hidden interactive terminal input.
 * - Enforces Inferxe strong password policy (`validatePasswordStrength`).
 * - Hashes via `hashPassword()` (OWASP Argon2id PHC string) and self-verifies in memory.
 * - Pre-checks for existing `admin@inferxe.com`, canonical Super Admin ID, or active `superadmin`
 *   to prevent duplicate Super Admin creation while preserving existing Admin accounts.
 * - Never logs, prints, or stores plaintext passwords, password hashes, secrets, or service keys.
 * - Verifies the inserted record and records a non-secret event in `audit_logs`.
 *
 * Usage (run directly in your local terminal):
 *   node backend/scripts/provision-superadmin.mjs
 */

import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadBackendEnv, ROOT_ENV_PATH } from '../auth/envLoader.js'
import {
  hashPassword,
  validatePasswordStrength,
  verifyPassword,
} from '../auth/adminPassword.js'
import {
  PRIMARY_SUPERADMIN_EMAIL,
  PRIMARY_SUPERADMIN_ID,
  classifyAdminInsertError,
  recordAdminAuditLog,
  resolveAdminRoleFromRow,
} from '../auth/adminSessionStore.js'
import { getSupabaseAdminClient } from '../lib/supabase.js'
import { promptHidden } from './reset-superadmin-password.mjs'

const TARGET_SUPERADMIN_ID = PRIMARY_SUPERADMIN_ID
const TARGET_SUPERADMIN_EMAIL = PRIMARY_SUPERADMIN_EMAIL
const TARGET_SUPERADMIN_ROLE = 'superadmin'

/**
 * Provision the canonical Super Admin account interactively (dependency-injectable for offline tests).
 */
export async function runSuperadminProvision(deps = {}) {
  const {
    loadEnv = (opts) => loadBackendEnv(opts),
    getClient = getSupabaseAdminClient,
    promptFn = promptHidden,
    recordAuditFn = recordAdminAuditLog,
    stdin = process.stdin,
    stdout = process.stdout,
    log = console.log,
    errorLog = console.error,
  } = deps

  loadEnv()
  loadEnv({ envPath: ROOT_ENV_PATH, override: false })

  log('=== Inferxe Super Admin Interactive Provisioning ===')
  log(`Target Account ID:    ${TARGET_SUPERADMIN_ID}`)
  log(`Target Account Email: ${TARGET_SUPERADMIN_EMAIL}`)
  log(`Target Role / Status: ${TARGET_SUPERADMIN_ROLE} / active`)
  log('Password policy: 12–128 chars, upper, lower, number, and symbol.\n')

  if (!stdin?.isTTY || !stdout?.isTTY) {
    errorLog('Error: Interactive terminal (TTY) is required so password input stays hidden.')
    return { ok: false, exitCode: 1, stage: 'tty_check' }
  }

  let supabase
  try {
    supabase = getClient()
  } catch (err) {
    errorLog(`Error: Supabase backend configuration invalid: ${err.message}`)
    return { ok: false, exitCode: 1, stage: 'supabase_config' }
  }

  // 1. Check whether the canonical account or any superadmin already exists before prompting.
  const existingCheck = await supabase
    .from('admin_users')
    .select('id, email, role, is_active, session_version, created_at')
    .or(
      `id.eq.${TARGET_SUPERADMIN_ID},email.ilike.${TARGET_SUPERADMIN_EMAIL},role.eq.${TARGET_SUPERADMIN_ROLE}`,
    )

  if (existingCheck.error) {
    errorLog(
      `Error: Failed to query admin_users (code=${existingCheck.error.code || 'unknown'}): ${existingCheck.error.message}`,
    )
    return { ok: false, exitCode: 1, stage: 'account_lookup' }
  }

  const existingRows = existingCheck.data || []
  if (existingRows.length > 0) {
    const exactMatch = existingRows.find(
      (row) =>
        String(row.id || '').toLowerCase() === TARGET_SUPERADMIN_ID &&
        String(row.email || '').trim().toLowerCase() === TARGET_SUPERADMIN_EMAIL,
    )
    if (exactMatch && existingRows.length === 1) {
      const resolvedRole = resolveAdminRoleFromRow(exactMatch, { hasRoleColumn: 'role' in exactMatch })
      const isHealthy = resolvedRole === TARGET_SUPERADMIN_ROLE && Boolean(exactMatch.is_active)
      log('Account already exists — skipping creation to prevent duplicates:')
      log(`- ID:              ${exactMatch.id}`)
      log(`- Email:           ${exactMatch.email}`)
      log(`- Role:            ${resolvedRole || 'invalid'}`)
      log(`- Active:          ${Boolean(exactMatch.is_active)}`)
      log(`- Session Version: ${exactMatch.session_version}`)
      if (!isHealthy) {
        errorLog('Warning: Existing account does not have role=superadmin and is_active=true.')
        return { ok: false, exitCode: 1, stage: 'existing_invalid_state', account: exactMatch }
      }
      log('\nTo change its password later, run: node backend/scripts/reset-superadmin-password.mjs')
      return { ok: true, exitCode: 0, stage: 'already_exists', account: exactMatch }
    }

    errorLog('Error: Conflicting Super Admin or admin@inferxe.com record already exists. Aborting without changes:')
    for (const row of existingRows) {
      errorLog(`- ID=${row.id}, Email=${row.email}, Role=${row.role}, Active=${Boolean(row.is_active)}`)
    }
    return { ok: false, exitCode: 1, stage: 'duplicate_conflict' }
  }

  // 2. Prompt securely for password + confirmation using hidden TTY input.
  let password = ''
  let confirmPassword = ''
  try {
    password = await promptFn('Enter Super Admin password: ')
    confirmPassword = await promptFn('Confirm Super Admin password: ')
  } catch (err) {
    errorLog(`\nAborted: ${err.message}`)
    return { ok: false, exitCode: 1, stage: 'prompt' }
  }

  if (password !== confirmPassword) {
    password = ''
    confirmPassword = ''
    errorLog('Error: Password confirmation does not match. No changes were made.')
    return { ok: false, exitCode: 1, stage: 'confirm_mismatch' }
  }

  const strength = validatePasswordStrength(password)
  if (!strength.valid) {
    password = ''
    confirmPassword = ''
    errorLog(`Error: ${strength.error} No changes were made.`)
    return { ok: false, exitCode: 1, stage: 'strength_validation' }
  }

  // 3. Hash with Argon2id (OWASP defaults) and self-verify in memory before wiping plaintext.
  const passwordHash = hashPassword(password)
  const verified = verifyPassword(password, passwordHash)
  password = ''
  confirmPassword = ''

  if (!verified) {
    errorLog('Error: Internal Argon2id self-verification failed. No changes were made.')
    return { ok: false, exitCode: 1, stage: 'hash_self_verify' }
  }

  const nowIso = new Date().toISOString()

  // 4. Insert strictly the canonical Super Admin row (leaving existing Admin accounts untouched).
  const insertResult = await supabase
    .from('admin_users')
    .insert({
      id: TARGET_SUPERADMIN_ID,
      email: TARGET_SUPERADMIN_EMAIL,
      password_hash: passwordHash,
      role: TARGET_SUPERADMIN_ROLE,
      is_active: true,
      session_version: 1,
      created_at: nowIso,
      updated_at: nowIso,
    })
    .select('id, email, role, is_active, session_version, created_at')

  if (insertResult.error) {
    const classified = classifyAdminInsertError(insertResult.error)
    errorLog(`Error: ${classified.message} (code=${classified.code || insertResult.error.code || 'unknown'})`)
    return { ok: false, exitCode: 1, stage: 'insert_failed' }
  }

  // 5. Verify inserted account and role via read-back query (never selecting password_hash).
  const verifyResult = await supabase
    .from('admin_users')
    .select('id, email, role, is_active, session_version, created_at')
    .eq('id', TARGET_SUPERADMIN_ID)
    .maybeSingle()

  const row = verifyResult.data
  const resolvedRole = row ? resolveAdminRoleFromRow(row, { hasRoleColumn: 'role' in row }) : null

  if (
    verifyResult.error ||
    !row ||
    String(row.id || '').toLowerCase() !== TARGET_SUPERADMIN_ID ||
    String(row.email || '').trim().toLowerCase() !== TARGET_SUPERADMIN_EMAIL ||
    resolvedRole !== TARGET_SUPERADMIN_ROLE ||
    row.is_active !== true
  ) {
    errorLog('Error: Inserted account verification failed. Please inspect public.admin_users.')
    return { ok: false, exitCode: 1, stage: 'post_insert_verify_failed' }
  }

  // 6. Record non-secret audit event in public.audit_logs.
  try {
    await recordAuditFn(
      {
        action: 'superadmin.account.provisioned_cli',
        targetType: 'admin_user',
        targetId: TARGET_SUPERADMIN_ID,
        details: {
          email: TARGET_SUPERADMIN_EMAIL,
          role: TARGET_SUPERADMIN_ROLE,
          is_active: true,
          method: 'local_interactive_cli',
        },
      },
      supabase,
    )
  } catch (auditErr) {
    errorLog(`Warning: Super Admin created, but audit log write failed: ${auditErr?.message || 'unknown error'}`)
  }

  log('\nSuper Admin account provisioned and verified successfully:')
  log(`- Account ID:      ${row.id}`)
  log(`- Email:           ${row.email}`)
  log(`- Role:            ${resolvedRole}`)
  log(`- Active:          ${row.is_active}`)
  log(`- Session Version: ${row.session_version}`)
  log(`- Created At:      ${row.created_at}`)
  log('\nAll existing standard Admin accounts were preserved untouched.')
  log('Next: start the dev/auth server and sign in as admin@inferxe.com.')
  return { ok: true, exitCode: 0, stage: 'completed', account: row }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

if (isDirectExecution) {
  runSuperadminProvision()
    .then((result) => {
      process.exitCode = result.exitCode
    })
    .catch((err) => {
      console.error(`Unexpected error: ${err?.message || 'Provisioning failed.'}`)
      process.exitCode = 1
    })
}
