/**
 * The Cognito user pool and app client this frontend signs customers in with, read only from VITE_COGNITO_*.
 *
 * There is deliberately no built-in default: a build or a dev server without configuration used to fall back silently
 * to the production pool. `vite build` refuses to run when this throws (vite.config.ts), and the app shows a
 * configuration error instead of starting (main.tsx). The values are public identifiers, not secrets.
 *
 * Kept free of browser APIs so vite.config.ts can import it at build time.
 */

export type CognitoEnv = Record<string, string | undefined>

export interface CognitoConfig {
  region: string
  userPoolId: string
  userPoolClientId: string
  /** The `iss` claim of this pool's tokens. */
  issuer: string
  /** Hosted UI (Google/GitHub sign-in); present only when the domain and both redirect lists are configured. */
  oauth?: { domain: string; redirectSignIn: string[]; redirectSignOut: string[] }
}

export class CognitoConfigError extends Error {
  readonly problems: string[]

  constructor(problems: string[]) {
    super(`Cognito is not configured for this frontend:\n- ${problems.join('\n- ')}\n` +
      'Set the VITE_COGNITO_* variables (frontend/.env locally, the Vercel project settings in production); see frontend/.env.example.')
    this.name = 'CognitoConfigError'
    this.problems = problems
  }
}

// e.g. ap-south-1_AbC123xyz: the region, an underscore, then the pool's own id.
const POOL_ID = /^([a-z]{2}(?:-[a-z]+)+-\d)_[A-Za-z0-9]+$/
// App client ids are lowercase letters and digits (26 characters today).
const CLIENT_ID = /^[a-z0-9]{20,128}$/
const PLACEHOLDER = /x{6,}|your-|example|changeme|<|>/i

const clean = (value: string | undefined) => (value || '').trim()

function urlList(raw: string, name: string, problems: string[]): string[] {
  const urls = raw.split(',').map((u) => u.trim()).filter(Boolean)
  for (const u of urls) {
    let ok = false
    try {
      const parsed = new URL(u)
      ok = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname))
    } catch {
      ok = false
    }
    if (!ok) problems.push(`${name} contains "${u}": use absolute https:// URLs (http:// only for localhost)`)
  }
  return urls
}

/** The validated configuration; throws CognitoConfigError listing every problem. */
export function readCognitoConfig(env: CognitoEnv): CognitoConfig {
  const problems: string[] = []
  const authority = clean(env.VITE_COGNITO_AUTHORITY)
  const userPoolId = clean(env.VITE_COGNITO_USER_POOL_ID) || authority.split('/').pop() || ''
  const userPoolClientId = clean(env.VITE_COGNITO_CLIENT_ID)

  if (!userPoolId) problems.push('VITE_COGNITO_USER_POOL_ID is not set')
  else if (PLACEHOLDER.test(userPoolId) || !POOL_ID.test(userPoolId)) {
    problems.push(`VITE_COGNITO_USER_POOL_ID "${userPoolId}" is not a user pool id (expected e.g. ap-south-1_AbC123xyz)`)
  }
  if (!userPoolClientId) problems.push('VITE_COGNITO_CLIENT_ID is not set')
  else if (PLACEHOLDER.test(userPoolClientId) || !CLIENT_ID.test(userPoolClientId)) {
    problems.push(`VITE_COGNITO_CLIENT_ID "${userPoolClientId}" is not an app client id (lowercase letters and digits)`)
  }

  const poolRegion = POOL_ID.exec(userPoolId)?.[1] || ''
  const region = clean(env.VITE_COGNITO_REGION) || poolRegion
  if (poolRegion && region !== poolRegion) {
    problems.push(`VITE_COGNITO_REGION "${region}" does not match the user pool's region "${poolRegion}"`)
  }

  const domain = clean(env.VITE_COGNITO_DOMAIN).replace(/^https?:\/\//, '').replace(/\/+$/, '')
  const signIn = clean(env.VITE_COGNITO_REDIRECT_SIGN_IN)
  const signOut = clean(env.VITE_COGNITO_REDIRECT_SIGN_OUT)
  let oauth: CognitoConfig['oauth']
  if (domain || signIn || signOut) {
    // Hosted UI is all-or-nothing: a partial setup used to disable it silently.
    if (!domain || !signIn || !signOut) {
      problems.push('hosted UI sign-in needs VITE_COGNITO_DOMAIN, VITE_COGNITO_REDIRECT_SIGN_IN and VITE_COGNITO_REDIRECT_SIGN_OUT together (or none of them)')
    } else if (PLACEHOLDER.test(domain)) {
      problems.push(`VITE_COGNITO_DOMAIN "${domain}" is a placeholder`)
    } else {
      oauth = {
        domain,
        redirectSignIn: urlList(signIn, 'VITE_COGNITO_REDIRECT_SIGN_IN', problems),
        redirectSignOut: urlList(signOut, 'VITE_COGNITO_REDIRECT_SIGN_OUT', problems),
      }
    }
  }

  if (problems.length) throw new CognitoConfigError(problems)
  return {
    region,
    userPoolId,
    userPoolClientId,
    issuer: `https://cognito-idp.${poolRegion}.amazonaws.com/${userPoolId}`,
    ...(oauth ? { oauth } : {}),
  }
}

/** The configuration, or null when it is missing or invalid (callers that must not throw at import time). */
export function cognitoConfigOrNull(env: CognitoEnv): CognitoConfig | null {
  try {
    return readCognitoConfig(env)
  } catch {
    return null
  }
}
