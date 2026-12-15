import '../../tests/support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import test from 'node:test'

// Loads the module first: on runtimes without crypto.argon2Sync it installs the @node-rs/argon2 shim used below.
const { hashPassword, verifyPasswordWithReason, verifyPasswordWithReasonAsync } = await import('../adminPassword.js')

const b64 = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '')

/** PHC string for any variant, derived with the same sync primitive the verifier uses (low cost: test speed only). */
function phc(variant, password, { memory = 1024, passes = 1, parallelism = 1, versionSegment = true } = {}) {
  const salt = crypto.randomBytes(16)
  const tag = crypto.argon2Sync(variant, { message: Buffer.from(password), nonce: salt, parallelism, tagLength: 32, memory, passes })
  return `$${variant}${versionSegment ? '$v=19' : ''}$m=${memory},t=${passes},p=${parallelism}$${b64(salt)}$${b64(tag)}`
}

// Regression: on Node < 24.7 (no crypto.argon2) the async verifier fell back to the synchronous path and blocked the
// event loop for every admin login. It now uses @node-rs/argon2's async hashRaw; results must equal the sync verifier.
test('async and sync admin password verification agree for every Argon2 variant', async () => {
  for (const variant of ['argon2id', 'argon2i', 'argon2d']) {
    for (const versionSegment of [true, false]) {
      const h = phc(variant, 'Right#Password2026', { versionSegment })
      for (const pw of ['Right#Password2026', 'Wrong#Password2026']) {
        const sync = verifyPasswordWithReason(pw, h)
        const asyncResult = await verifyPasswordWithReasonAsync(pw, h)
        assert.deepEqual(asyncResult, sync, `${variant} v=${versionSegment} ${pw}`)
        assert.equal(asyncResult.valid, pw === 'Right#Password2026')
      }
    }
  }
})

test('async verification keeps the production Argon2 cost and rejects malformed or empty input', async () => {
  const h = hashPassword('DevAccount#2026!Secure')
  assert.match(h, /^\$argon2id\$v=19\$m=65536,t=3,p=1\$/) // defaults unchanged: 64 MiB, 3 passes
  const r = await verifyPasswordWithReasonAsync('DevAccount#2026!Secure', h)
  assert.deepEqual({ valid: r.valid, reason: r.reason, meta: r.meta },
    { valid: true, reason: 'ok', meta: { variant: 'argon2id', memory: 65536, passes: 3, parallelism: 1 } })
  assert.equal((await verifyPasswordWithReasonAsync('', h)).reason, 'invalid_input')
  assert.equal((await verifyPasswordWithReasonAsync('x', '$argon2id$v=19$m=1,t=1,p=1$AAAA$AAAA')).reason, 'malformed_hash')
})
