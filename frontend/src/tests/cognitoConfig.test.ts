import { describe, expect, it } from 'vitest'
import { CognitoConfigError, cognitoConfigOrNull, readCognitoConfig } from '../lib/cognitoConfig'

const VALID = {
  VITE_COGNITO_REGION: 'ap-south-1',
  VITE_COGNITO_USER_POOL_ID: 'ap-south-1_AbC123xyz',
  VITE_COGNITO_CLIENT_ID: 'abcdefghij0123456789klmnop',
}

const problems = (env: Record<string, string | undefined>) => {
  try {
    readCognitoConfig(env)
    return []
  } catch (err) {
    expect(err).toBeInstanceOf(CognitoConfigError)
    return (err as CognitoConfigError).problems
  }
}

describe('Cognito configuration (no built-in default)', () => {
  it('accepts a complete configuration and derives the issuer', () => {
    const cfg = readCognitoConfig(VALID)
    expect(cfg).toEqual({
      region: 'ap-south-1', userPoolId: 'ap-south-1_AbC123xyz', userPoolClientId: 'abcdefghij0123456789klmnop',
      issuer: 'https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_AbC123xyz',
    })
  })

  it('refuses a missing configuration instead of falling back to any pool', () => {
    expect(problems({})).toEqual(['VITE_COGNITO_USER_POOL_ID is not set', 'VITE_COGNITO_CLIENT_ID is not set'])
    expect(cognitoConfigOrNull({})).toBeNull()
    expect(() => readCognitoConfig({})).toThrow(/VITE_COGNITO_\* variables/)
  })

  it('refuses the .env.example placeholders and malformed values', () => {
    expect(problems({ VITE_COGNITO_USER_POOL_ID: 'ap-south-1_xxxxxxxxx', VITE_COGNITO_CLIENT_ID: 'your-cognito-client-id' })).toHaveLength(2)
    expect(problems({ ...VALID, VITE_COGNITO_USER_POOL_ID: 'not-a-pool' })[0]).toMatch(/not a user pool id/)
    expect(problems({ ...VALID, VITE_COGNITO_CLIENT_ID: 'Has Spaces And CAPS' })[0]).toMatch(/not an app client id/)
  })

  it('takes the pool from VITE_COGNITO_AUTHORITY when the id is not set, and checks the region', () => {
    const cfg = readCognitoConfig({ VITE_COGNITO_CLIENT_ID: VALID.VITE_COGNITO_CLIENT_ID,
      VITE_COGNITO_AUTHORITY: 'https://cognito-idp.eu-west-1.amazonaws.com/eu-west-1_Pool42' })
    expect(cfg.userPoolId).toBe('eu-west-1_Pool42')
    expect(cfg.region).toBe('eu-west-1')
    expect(problems({ ...VALID, VITE_COGNITO_REGION: 'us-east-1' })[0]).toMatch(/does not match/)
  })

  it('configures the hosted UI only when it is complete and its URLs are absolute', () => {
    expect(readCognitoConfig(VALID).oauth).toBeUndefined()
    const cfg = readCognitoConfig({ ...VALID, VITE_COGNITO_DOMAIN: 'https://inferxe.auth.ap-south-1.amazoncognito.com/',
      VITE_COGNITO_REDIRECT_SIGN_IN: 'https://app.example.org/login, http://localhost:5173/login',
      VITE_COGNITO_REDIRECT_SIGN_OUT: 'https://app.example.org' })
    expect(cfg.oauth).toEqual({ domain: 'inferxe.auth.ap-south-1.amazoncognito.com',
      redirectSignIn: ['https://app.example.org/login', 'http://localhost:5173/login'], redirectSignOut: ['https://app.example.org'] })
    expect(problems({ ...VALID, VITE_COGNITO_DOMAIN: 'inferxe.auth.ap-south-1.amazoncognito.com' })[0]).toMatch(/together/)
    expect(problems({ ...VALID, VITE_COGNITO_DOMAIN: 'inferxe.auth.ap-south-1.amazoncognito.com',
      VITE_COGNITO_REDIRECT_SIGN_IN: '/login', VITE_COGNITO_REDIRECT_SIGN_OUT: 'http://evil.test' })).toHaveLength(2)
    expect(problems({ ...VALID, VITE_COGNITO_DOMAIN: 'your-cognito-domain.auth.ap-south-1.amazoncognito.com',
      VITE_COGNITO_REDIRECT_SIGN_IN: 'https://a.test/login', VITE_COGNITO_REDIRECT_SIGN_OUT: 'https://a.test' })[0]).toMatch(/placeholder/)
  })
})
