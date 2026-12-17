import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    include: ['src/tests/**/*.test.ts', 'src/tests/**/*.test.tsx'],
    setupFiles: ['./src/tests/setup.ts'],
    // Tests expect the default same-origin API bases; a developer's frontend/.env or shell environment must not
    // change results. (Vite lets process-environment VITE_* override .env, and Git Bash rewrites a value like
    // "/api/admin" into "C:/Program Files/Git/api/admin" before Node sees it.) Empty = the code's own default.
    env: {
      VITE_NOTIFICATIONS_API_ENDPOINT: '',
      VITE_ADMIN_AUTH_ENDPOINT: '',
      VITE_INFERENCE_API_ENDPOINT: '',
      VITE_RAG_API_ENDPOINT: '',
      VITE_LLM_API_ENDPOINT: '',
      VITE_OLLAMA_ENDPOINT: '',
      VITE_FORM_ENDPOINT: '',
      // Test-only Cognito identifiers (src/lib/cognitoConfig.ts has no default): never a real pool.
      VITE_COGNITO_REGION: 'ap-south-1',
      VITE_COGNITO_USER_POOL_ID: 'ap-south-1_TestPool01',
      VITE_COGNITO_CLIENT_ID: 'testappclient0000000000000',
      VITE_COGNITO_AUTHORITY: '',
      VITE_COGNITO_DOMAIN: '',
      VITE_COGNITO_REDIRECT_SIGN_IN: '',
      VITE_COGNITO_REDIRECT_SIGN_OUT: '',
    },
    // Tests that render the whole app cold-load the lazy console bundle; allow for slow machines.
    testTimeout: 20000,
    hookTimeout: 30000,
  },
})
