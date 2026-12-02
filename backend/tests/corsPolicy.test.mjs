import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import test from 'node:test'

import { applyCorsHeaders, isOriginAllowed } from '../scripts/corsPolicy.mjs'

const KEYS = ['FRONTEND_URL', 'CORS_ALLOWED_ORIGINS', 'ALLOW_VERCEL_PREVIEW_ORIGINS', 'NODE_ENV', 'INFERXE_ENV', 'APP_ENV']

function withEnv(vars, fn) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
  for (const k of KEYS) delete process.env[k]
  Object.assign(process.env, vars)
  try { return fn() } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v)
  }
}

const PRODUCTION = {
  NODE_ENV: 'production',
  FRONTEND_URL: 'https://inferxe-main-project-ouf1.vercel.app',
  CORS_ALLOWED_ORIGINS: 'https://inferxe-main-project-ouf1.vercel.app, https://staging.inferxe.example/',
}

test('production allows exactly the configured frontend origins', () => withEnv(PRODUCTION, () => {
  assert.equal(isOriginAllowed('https://inferxe-main-project-ouf1.vercel.app'), true)
  assert.equal(isOriginAllowed('https://staging.inferxe.example'), true) // trailing slash in the list is ignored
  assert.equal(isOriginAllowed('https://inferxe-main-project-ouf1.vercel.app/'), true)
}))

test('production rejects other vercel.app sites, even with the old ALLOW_VERCEL_PREVIEW_ORIGINS=true', () =>
  withEnv({ ...PRODUCTION, ALLOW_VERCEL_PREVIEW_ORIGINS: 'true' }, () => {
    for (const origin of [
      'https://attacker.vercel.app',
      'https://inferxe-main-project-ouf1-git-feature-team.vercel.app', // a preview: reaches /api through its own rewrite
      'https://inferxe-main-project-ouf1.vercel.app.evil.example',
      'http://inferxe-main-project-ouf1.vercel.app', // wrong scheme
      'null',
      '',
    ]) assert.equal(isOriginAllowed(origin), false, origin)
  }))

test('localhost is refused on production hosts unless listed explicitly', () => {
  for (const marker of [{ NODE_ENV: 'production' }, { INFERXE_ENV: 'production' }, { APP_ENV: 'staging' }]) {
    withEnv(marker, () => {
      assert.equal(isOriginAllowed('http://localhost:5173'), false, JSON.stringify(marker))
      assert.equal(isOriginAllowed('http://127.0.0.1:5173'), false, JSON.stringify(marker))
    })
  }
  withEnv({ NODE_ENV: 'production', CORS_ALLOWED_ORIGINS: 'http://localhost:5173' }, () => {
    assert.equal(isOriginAllowed('http://localhost:5173'), true)
    assert.equal(isOriginAllowed('http://localhost:4173'), false)
  })
})

test('local development allows localhost frontends', () => withEnv({ NODE_ENV: 'development' }, () => {
  for (const origin of ['http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:4173', 'http://localhost:3000']) {
    assert.equal(isOriginAllowed(origin), true, origin)
  }
  assert.equal(isOriginAllowed('https://attacker.vercel.app'), false)
  assert.equal(isOriginAllowed('http://localhost.evil.example'), false)
}))

function headersFor(origin) {
  const headers = {}
  applyCorsHeaders({ headers: origin ? { origin } : {} }, { setHeader: (k, v) => { headers[k.toLowerCase()] = v } })
  return headers
}

test('applyCorsHeaders echoes only allowed origins, with credentials, and always varies on Origin', () =>
  withEnv(PRODUCTION, () => {
    const allowed = headersFor('https://inferxe-main-project-ouf1.vercel.app')
    assert.equal(allowed['access-control-allow-origin'], 'https://inferxe-main-project-ouf1.vercel.app')
    assert.equal(allowed['access-control-allow-credentials'], 'true')
    assert.equal(allowed.vary, 'Origin')

    const refused = headersFor('https://attacker.vercel.app')
    assert.equal(refused['access-control-allow-origin'], undefined)
    assert.equal(refused['access-control-allow-credentials'], undefined)
    assert.equal(refused.vary, 'Origin')

    assert.equal(headersFor(undefined)['access-control-allow-origin'], undefined) // same-origin requests: nothing to add
  }))
