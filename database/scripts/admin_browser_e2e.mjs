// Browser checks of admin authentication against the isolated gateway (run by admin_browser_e2e.py).
// Env: BASE_URL, ADMIN_PASSWORD, PLAYWRIGHT_CORE (path to an installed playwright-core), CHROME (browser executable).
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.PLAYWRIGHT_CORE)
const BASE = process.env.BASE_URL
const PW = process.env.ADMIN_PASSWORD
const results = []
const check = (name, ok, detail = '') => {
  results.push(ok)
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : `  [${detail}]`}`)
}

async function login(page, email, password) {
  await page.goto(`${BASE}/login`)
  await page.fill('input[type="email"]', email)
  await page.fill('input[autocomplete="current-password"]', password)
  await page.click('button[type="submit"]')
}

// Everything readable by page scripts: storage and non-HttpOnly cookies.
const scriptVisible = (page) => page.evaluate(() => {
  const dump = (s) => Object.fromEntries(Array.from({ length: s.length }, (_, i) => [s.key(i), s.getItem(s.key(i))]))
  return { local: dump(localStorage), session: dump(sessionStorage), cookie: document.cookie }
})

const api = (page, method, path, headers = {}) => page.evaluate(async ([m, p, h]) => {
  const r = await fetch(p, { method: m, headers: { 'Content-Type': 'application/json', ...h }, body: m === 'GET' ? undefined : '{}' })
  return r.status
}, [method, path, headers])

const browser = await chromium.launch({ executablePath: process.env.CHROME, headless: true })
try {
  // ── superadmin ──────────────────────────────────────────────────────────────────────────────────────────────────
  console.log('### superadmin in the browser')
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  await login(page, 'admin@inferxe.com', 'definitely-wrong-password')
  await page.waitForTimeout(1500)
  check('wrong password stays on /login', page.url().includes('/login'), page.url())

  await login(page, 'admin@inferxe.com', PW)
  await page.waitForURL(/\/dashboard/, { timeout: 30000 })
  check('superadmin signs in and reaches the dashboard', page.url().includes('/dashboard'), page.url())

  const cookies = await ctx.cookies()
  const session = cookies.find((c) => c.name === 'inferxe_admin_session')
  check('session cookie is HttpOnly, SameSite=Lax, Path=/api', Boolean(session && session.httpOnly && session.sameSite === 'Lax' && session.path === '/api'),
    JSON.stringify(session && { httpOnly: session.httpOnly, sameSite: session.sameSite, path: session.path }))
  const visible = await scriptVisible(page)
  const visibleText = JSON.stringify(visible)
  check('page scripts cannot see the admin session token', Boolean(session) && !visibleText.includes(session.value))
  check('no JWT anywhere in localStorage, sessionStorage or document.cookie', !/eyJ[\w-]+\.[\w-]+\./.test(visibleText))
  const stored = JSON.parse(visible.local.inferxe_auth_session || '{}')
  check('stored session record holds only the cookie marker', stored.token === 'admin-cookie-session' && stored.user?.role === 'superadmin',
    JSON.stringify({ token: stored.token, role: stored.user?.role }))

  await page.goto(`${BASE}/dashboard/superadmin/admins`)
  await page.waitForTimeout(2500)
  check('superadmin page opens for a superadmin', page.url().endsWith('/dashboard/superadmin/admins'), page.url())
  check('superadmin API works from the page (cookie only)', (await api(page, 'GET', '/api/superadmin/admins')) === 200)
  check('cookie-authenticated write without X-Inferxe-Admin is refused (403)',
    (await api(page, 'POST', '/api/v1/gpu/health/gpu-0/check')) === 403)
  const withHeader = await api(page, 'POST', '/api/v1/gpu/health/gpu-0/check', { 'X-Inferxe-Admin': '1' })
  check('the same write with X-Inferxe-Admin passes authentication', ![401, 403].includes(withHeader), withHeader)

  await page.reload()
  await page.waitForTimeout(2000)
  check('session persists across a reload', page.url().endsWith('/dashboard/superadmin/admins'), page.url())

  // Sign out through the UI.
  await page.goto(`${BASE}/dashboard`)
  await page.waitForSelector('.cx-account__trigger', { timeout: 20000 })
  await page.click('.cx-account__trigger')
  await page.getByRole('menuitem', { name: /sign out/i }).click()
  await page.waitForURL(/\/login/, { timeout: 20000 })
  check('sign-out returns to /login', page.url().includes('/login'), page.url())
  const after = await scriptVisible(page)
  check('sign-out clears the stored session', !after.local.inferxe_auth_session)
  check('sign-out removes the session cookie', !(await ctx.cookies()).some((c) => c.name === 'inferxe_admin_session' && c.value))
  // Replaying the old cookie value after sign-out: the server revoked it.
  await ctx.addCookies([{ ...session }])
  check('the old session cookie is refused after sign-out (401)', (await api(page, 'POST', '/api/admin/verify')) === 401)
  await ctx.close()

  // ── admin (not superadmin) ──────────────────────────────────────────────────────────────────────────────────────
  console.log('### admin role separation')
  const actx = await browser.newContext()
  const apage = await actx.newPage()
  await login(apage, 'alex.chen@inferxe.internal', PW)
  await apage.waitForURL(/\/dashboard/, { timeout: 30000 })
  await apage.goto(`${BASE}/dashboard/superadmin/admins`)
  await apage.waitForTimeout(2500)
  check('admin is sent away from superadmin pages', !apage.url().includes('/superadmin'), apage.url())
  check('superadmin API refuses an admin (403)', (await api(apage, 'GET', '/api/superadmin/admins')) === 403)

  // Server-side revocation while the page is open: the next guarded navigation goes to /login.
  await api(apage, 'POST', '/api/admin/logout')
  await apage.goto(`${BASE}/dashboard/gpu-health`)
  await apage.waitForURL(/\/login/, { timeout: 20000 }).catch(() => {})
  check('a revoked session sends the UI back to /login', apage.url().includes('/login'), apage.url())
  await actx.close()

  // ── expired local record and forged cookie ──────────────────────────────────────────────────────────────────────
  console.log('### expired and forged sessions')
  const fctx = await browser.newContext()
  const fpage = await fctx.newPage()
  await fpage.goto(`${BASE}/login`)
  await fpage.evaluate(() => localStorage.setItem('inferxe_auth_session', JSON.stringify({
    token: 'admin-cookie-session', expiresAt: Date.now() - 1000,
    user: { id: 'x', fullName: 'X', email: 'admin@inferxe.com', username: 'x', role: 'superadmin' } })))
  await fpage.goto(`${BASE}/dashboard/superadmin/admins`)
  await fpage.waitForURL(/\/login/, { timeout: 20000 }).catch(() => {})
  check('an expired session record is not honoured', fpage.url().includes('/login'), fpage.url())

  const forged = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ4Iiwicm9sZSI6InN1cGVyYWRtaW4iLCJzaWQiOiJ4Iiwic3YiOjEsImV4cCI6NDEwMjQ0NDgwMH0.c2lnbmF0dXJl'
  await fctx.addCookies([{ name: 'inferxe_admin_session', value: forged, url: `${BASE}/api/` }])
  await fpage.evaluate(() => localStorage.setItem('inferxe_auth_session', JSON.stringify({
    token: 'admin-cookie-session', expiresAt: Date.now() + 3600_000,
    user: { id: 'x', fullName: 'X', email: 'admin@inferxe.com', username: 'x', role: 'superadmin' } })))
  await fpage.goto(`${BASE}/dashboard/superadmin/admins`)
  await fpage.waitForURL(/\/login/, { timeout: 20000 }).catch(() => {})
  check('a forged cookie with a tampered local record is sent to /login', fpage.url().includes('/login'), fpage.url())
  check('the forged cookie is refused by the API (401)', (await api(fpage, 'GET', '/api/superadmin/admins')) === 401)
  await fctx.close()
} finally {
  await browser.close()
}
const passed = results.filter(Boolean).length
console.log(`\n${passed} passed, ${results.length - passed} failed`)
process.exit(passed === results.length ? 0 : 1)
