// @ts-nocheck
import './support/networkGuard.mjs' // test isolation guard: must stay the first import
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createSupabaseApiMiddleware,
  isAdminNotificationRequest,
} from '../api/supabaseApi.js'
import { createAdminToken } from '../auth/adminAuth.js'
import { createMockSupabaseMiddleware } from '../dev/mockSupabaseRest.js'

const TEST_ADMIN_SECRET = '0814ce1e2d4fff285f2d31e3a5ca010bda3a77a290cfc83c53d93826a9b0d8fbde08437360eb55ed706d53ad9b811a11'
process.env.ADMIN_SESSION_SECRET = TEST_ADMIN_SECRET

function makeAdminToken(overrides = {}) {
  const now = Math.floor(Date.now() / 1000)
  return createAdminToken(
    {
      sub: 'admin_usr_001',
      sid: 'sess_admin_001',
      sv: 1,
      role: 'admin',
      email: 'admin@inferxe.com',
      iat: now,
      exp: now + 3600,
      ...overrides,
    },
    TEST_ADMIN_SECRET
  )
}

function makeMockReqRes(path, method = 'GET', authHeader = '') {
  let statusCode = 200
  let responseData = null

  const req = {
    url: path,
    method,
    headers: {
      ...(authHeader ? { authorization: authHeader } : {}),
      accept: 'application/json',
      'content-type': 'application/json',
    },
    socket: { remoteAddress: '127.0.0.1' },
  }

  const res = {
    setHeader() {},
    get statusCode() {
      return statusCode
    },
    set statusCode(code) {
      statusCode = code
    },
    end(payload) {
      try {
        responseData = payload ? JSON.parse(payload) : null
      } catch {
        responseData = payload
      }
    },
  }

  return { req, res, getStatus: () => statusCode, getBody: () => responseData }
}

function createFakeSupabase(initialStore = {}) {
  const store = {
    notifications: initialStore.notifications ? [...initialStore.notifications] : [],
    profiles: initialStore.profiles ? [...initialStore.profiles] : [],
    organization_members: initialStore.organization_members ? [...initialStore.organization_members] : [],
  }

  return {
    from(table) {
      if (!store[table]) store[table] = []

      return {
        select(cols = '*', options = {}) {
          let filters = []
          let rangeLimit = null
          let rangeOffset = 0

          const queryObj = {
            eq(field, val) {
              filters.push({ field, val })
              return queryObj
            },
            order() {
              return queryObj
            },
            range(start, end) {
              rangeOffset = start
              rangeLimit = end - start + 1
              return queryObj
            },
            maybeSingle() {
              return queryObj.then((res) => {
                if (res.data && res.data.length > 0) return { data: res.data[0], error: null }
                return { data: null, error: null }
              })
            },
            single() {
              return queryObj.then((res) => {
                if (res.data && res.data.length > 0) return { data: res.data[0], error: null }
                return { data: null, error: { message: 'Row not found' } }
              })
            },
            then(resolve, reject) {
              let rows = [...store[table]]
              for (const f of filters) {
                rows = rows.filter((r) => r[f.field] === f.val)
              }
              const count = rows.length
              if (options.head) {
                return Promise.resolve({ data: null, count, error: null }).then(resolve, reject)
              }
              if (rangeLimit !== null) {
                rows = rows.slice(rangeOffset, rangeOffset + rangeLimit)
              }
              return Promise.resolve({ data: rows, count, error: null }).then(resolve, reject)
            },
          }
          return queryObj
        },
      }
    },
  }
}

test('1. Admin Token Routing: Valid Admin HS256 tokens to /api/notifications pass through to FastAPI (next is called)', async () => {
  const token = makeAdminToken()
  const middleware = createSupabaseApiMiddleware()

  const paths = [
    '/api/notifications',
    '/api/notifications?unread_only=false&limit=10&offset=0',
    '/api/notifications/unread-count',
    '/api/notifications/notif-123/read',
    '/api/notifications/read-all',
  ]

  for (const p of paths) {
    const method = p.includes('/read') || p.includes('/read-all') ? 'PATCH' : 'GET'
    const { req, res } = makeMockReqRes(p, method, `Bearer ${token}`)
    let nextCalled = false

    await middleware(req, res, () => {
      nextCalled = true
    })

    assert.equal(nextCalled, true, `Expected next() to be called for admin path ${p}`)
    assert.equal(res.statusCode, 200, `Expected status not modified before proxy for ${p}`)
  }
})

test('2. Customer Token Routing: Customer tokens to /api/notifications pass through to FastAPI 8002 (next is called)', async () => {
  const middleware = createSupabaseApiMiddleware()

  const paths = [
    '/api/notifications',
    '/api/notifications?unread_only=true&limit=10&offset=0',
    '/api/notifications/unread-count',
    '/api/notifications/notif-123/read',
    '/api/notifications/read-all',
  ]

  for (const p of paths) {
    const method = p.includes('/read') || p.includes('/read-all') ? 'PATCH' : 'GET'
    const { req, res } = makeMockReqRes(p, method, 'Bearer cognito-customer-token')
    let nextCalled = false

    await middleware(req, res, () => {
      nextCalled = true
    })

    assert.equal(nextCalled, true, `Expected customer request to ${p} to pass through to port 8002`)
    assert.equal(res.statusCode, 200)
  }
})

test('3. Unauthenticated and invalid /api/notifications requests pass through to FastAPI 8002 and fail isAdminNotificationRequest check', async () => {
  const middleware = createSupabaseApiMiddleware()
  const forgedToken = createAdminToken(
    {
      sub: 'hacker_admin',
      sid: 'sess_fake',
      sv: 1,
      role: 'admin',
      email: 'hacker@example.com',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    '1111111111111111111111111111111111111111111111111111111111111111'
  )
  const expiredToken = makeAdminToken({
    exp: Math.floor(Date.now() / 1000) - 100,
  })

  for (const authHeader of ['', `Bearer ${forgedToken}`, `Bearer ${expiredToken}`]) {
    const { req, res } = makeMockReqRes('/api/notifications', 'GET', authHeader)
    assert.equal(isAdminNotificationRequest(req), false)
    let nextCalled = false
    await middleware(req, res, () => {
      nextCalled = true
    })
    assert.equal(nextCalled, true, 'All /api/notifications requests must pass through to port 8002')
  }
})

test('4. Mock Supabase REST rejects /rest/v1/notifications so 5173/5174 never maintain a separate store', async (t) => {
  const saved = process.env.INFERXE_LOCAL_MOCK_SUPABASE
  process.env.INFERXE_LOCAL_MOCK_SUPABASE = '1'
  t.after(() => {
    if (saved === undefined) delete process.env.INFERXE_LOCAL_MOCK_SUPABASE
    else process.env.INFERXE_LOCAL_MOCK_SUPABASE = saved
  })

  const mock = createMockSupabaseMiddleware()
  const { req, res, getStatus, getBody } = makeMockReqRes('/rest/v1/notifications?user_id=eq.cust_1', 'GET')
  let nextCalled = false

  await mock(req, res, () => {
    nextCalled = true
  })

  assert.equal(nextCalled, false)
  assert.equal(getStatus(), 410)
  assert.equal(getBody().code, 'MOCK_NOTIFICATIONS_DISABLED')
})
