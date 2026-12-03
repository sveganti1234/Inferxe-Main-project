
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import { Amplify } from 'aws-amplify'

import '@fontsource-variable/jetbrains-mono'

import './styles/tokens.css'
import './styles/base.css'
import './styles/surfaces.css'
import './styles/layout.css'
import './styles/widgets.css'
import './styles/pages.css'
import './styles/scroll-features.css'
import './styles/inner.css'
import './styles/how.css'
import './styles/gpus.css'
import './styles/pricing.css'
import './styles/dev.css'
import './styles/security.css'
import './styles/company.css'
import './styles/contact.css'
import './styles/dashboard.css'
import './styles/auth.css'
import './styles/bot.css'
import './styles/dashboard-extra.css'
import './styles/index.css'

import App from './App'
import { CognitoConfigError, readCognitoConfig, type CognitoConfig } from './lib/cognitoConfig'

try {
  localStorage.removeItem('inferxe_registered_users')
} catch (error) {
  console.error('Unable to remove the legacy local customer credential store:', error)
}

// AWS Cognito configuration: VITE_COGNITO_* only. No built-in default (it used to be the production pool), so a
// misconfigured environment stops here with a clear message instead of silently signing users in elsewhere.
let cognito: CognitoConfig | null = null
let cognitoError: CognitoConfigError | null = null
try {
  cognito = readCognitoConfig(import.meta.env as Record<string, string | undefined>)
} catch (err) {
  if (!(err instanceof CognitoConfigError)) throw err
  cognitoError = err
  console.error(err.message)
}

if (cognito) {
  Amplify.configure({
    Auth: {
      Cognito: {
        userPoolId: cognito.userPoolId,
        userPoolClientId: cognito.userPoolClientId,
        loginWith: {
          email: true,
          ...(cognito.oauth
            ? {
                oauth: {
                  domain: cognito.oauth.domain,
                  scopes: ['openid', 'email', 'profile'],
                  redirectSignIn: cognito.oauth.redirectSignIn,
                  redirectSignOut: cognito.oauth.redirectSignOut,
                  responseType: 'code' as const,
                },
              }
            : {}),
        },
      },
    },
  })
}

createRoot(document.getElementById('root')!).render(
  cognitoError ? (
    <main style={{ maxWidth: 720, margin: '4rem auto', padding: '0 1rem', fontFamily: 'system-ui, sans-serif' }}>
      <h1>Inferxe is not configured</h1>
      <p>Sign-in cannot start because the Cognito settings are missing or invalid:</p>
      <ul>{cognitoError.problems.map((p) => <li key={p}>{p}</li>)}</ul>
      <p>Set the <code>VITE_COGNITO_*</code> variables (see <code>frontend/.env.example</code>) and restart.</p>
    </main>
  ) : (
    <StrictMode>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </StrictMode>
  ),
)
