/**
 * A customer who starts from the LLM portal (/login?next=/llm) must land in the LLM portal, not the GPU console,
 * even after switching to sign-up, creating the account, verifying it or resetting the password: every link and
 * redirect inside the sign-in screens keeps ?next=. Only safe destinations are kept (lib/signInNext).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'

vi.mock('aws-amplify/auth', () => ({
  signIn: vi.fn(),
  confirmSignIn: vi.fn(),
  signOut: vi.fn(async () => {}),
  signUp: vi.fn(async () => ({ isSignUpComplete: true, nextStep: { signUpStep: 'DONE' } })),
  confirmSignUp: vi.fn(),
  resendSignUpCode: vi.fn(),
  resetPassword: vi.fn(),
  confirmResetPassword: vi.fn(),
  fetchAuthSession: vi.fn(async () => ({})),
  signInWithRedirect: vi.fn(),
}))
vi.mock('aws-amplify/utils', () => ({ Hub: { listen: () => () => {} } }))

import Login from '../pages/Login'

let host: HTMLDivElement
let root: Root
let current = ''

function Probe() {
  const location = useLocation()
  current = `${location.pathname}${location.search}`
  return null
}

async function render(path: string) {
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Probe />
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/signup" element={<Login initialMode="signup" />} />
          <Route path="/forgot-password" element={<Login initialMode="forgot" />} />
        </Routes>
      </MemoryRouter>,
    ),
  )
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
}
const link = (text: string) => [...host.querySelectorAll<HTMLAnchorElement>('a')].find((a) => a.textContent?.trim() === text)
function setValue(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host) })
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren() })

describe('sign-in screens keep the LLM portal destination', () => {
  it('the Sign up and Forgot password links from /login?next=/llm keep next', async () => {
    await render('/login?next=%2Fllm')
    expect(link('Sign up')!.getAttribute('href')).toBe('/signup?next=%2Fllm')
    expect([...host.querySelectorAll('a')].some((a) => a.getAttribute('href') === '/forgot-password?next=%2Fllm')).toBe(true)
  })

  it('the Sign in link from /signup?next=/llm keeps next', async () => {
    await render('/signup?next=%2Fllm')
    expect(link('Sign in')!.getAttribute('href')).toBe('/login?next=%2Fllm')
  })

  it('creating the account sends the customer back to sign-in with next kept', async () => {
    await render('/signup?next=%2Fllm')
    const inputs = [...host.querySelectorAll<HTMLInputElement>('form input')]
    const byType = (type: string) => inputs.filter((i) => i.type === type)
    await act(async () => {
      setValue(byType('text')[0], 'Asha Rao')
      setValue(byType('email')[0], 'asha@example.test')
      for (const pw of byType('password')) setValue(pw, 'Str0ng!Passw0rd#2026')
      for (const box of byType('checkbox')) if (!box.checked) box.click()
    })
    await act(async () => { host.querySelector<HTMLFormElement>('form')!.requestSubmit() })
    for (let i = 0; i < 10 && !current.startsWith('/login'); i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    expect(current).toBe('/login?registered=1&email=asha%40example.test&next=%2Fllm')
  })

  it('without next, links stay plain (the GPU console remains the default)', async () => {
    await render('/login')
    expect(link('Sign up')!.getAttribute('href')).toBe('/signup')
  })

  it('an unsafe next is never carried along', async () => {
    await render('/login?next=https%3A%2F%2Fevil.example')
    expect(link('Sign up')!.getAttribute('href')).toBe('/signup')
    await act(async () => root.unmount())
    root = createRoot(host)
    await render('/login?next=%2Fdashboard%2Fsuper-admin')
    expect(link('Sign up')!.getAttribute('href')).toBe('/signup')
  })
})
