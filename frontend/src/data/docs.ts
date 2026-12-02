/**
 * Inferxe documentation (/docs). Plain data rendered by pages/Docs.tsx.
 * Keep it to what the product does today: features that are not available yet are listed with `soon`
 * (shown greyed out with a "Soon" badge, no page) — never describe them as working.
 */

export type DocBlock =
  | { p: string }
  | { list: string[] }
  | { code: string; lang: string; title?: string }
  | { note: string }
  | { table: { head: string[]; rows: string[][] } }
  /** Screenshot (in public/docs/) shown in a browser-window frame; `url` is the path shown in its address bar. */
  | { shot: string; url: string; alt: string }

export interface DocSection {
  id: string
  title: string
  blocks: DocBlock[]
}

export interface DocPage {
  slug: string
  title: string
  lead: string
  /** Render sections as numbered steps (a guide to follow in order). */
  steps?: boolean
  sections: DocSection[]
}

export interface DocGroup {
  title: string
  items: { slug: string; title: string; soon?: boolean }[]
}

const CONSOLE = '/dashboard/app'

const CURL = `curl -X POST https://<your-inferxe-host>/api/v1/inference \\
  -H "Authorization: Bearer $INFERXE_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "prompt": "Explain tensor parallelism in two sentences.",
    "max_tokens": 300,
    "temperature": 0.2
  }'`

const PYTHON = `import os
import requests

response = requests.post(
    "https://<your-inferxe-host>/api/v1/inference",
    headers={"Authorization": f"Bearer {os.environ['INFERXE_API_KEY']}"},
    json={
        "prompt": "Explain tensor parallelism in two sentences.",
        "max_tokens": 300,
        "temperature": 0.2,
    },
    timeout=60,
)
response.raise_for_status()
data = response.json()
print(data["response"])
print(data["usage"])  # prompt_tokens, completion_tokens, total_tokens`

const RESPONSE = `{
  "success": true,
  "provider": "…",
  "model": "…",
  "response": "Tensor parallelism splits each layer's weights across GPUs…",
  "usage": { "prompt_tokens": 14, "completion_tokens": 52, "total_tokens": 66 }
}`

export const DOC_PAGES: DocPage[] = [
  {
    slug: 'quick-start',
    title: 'Quick Start Guide',
    lead: 'From a new account to your first inference request. Follow the steps in order.',
    steps: true,
    sections: [
      {
        id: 'create-account',
        title: 'Create your account',
        blocks: [
          { p: 'On the Inferxe website, click Sign up in the top navigation. The sign-up form opens in a window over the page.' },
          { shot: '/docs/home.webp', url: '/', alt: 'Inferxe homepage with the Sign up button in the top navigation' },
          { p: 'Enter your full name, work email and a password, and optionally your phone number and organization.' },
          { shot: '/docs/signup.webp', url: '/signup', alt: 'The Create your account form, open over the homepage' },
          {
            list: [
              'Passwords need at least 8 characters, with an uppercase letter, a lowercase letter and a number.',
              'Accept the Terms of Service and Privacy Policy to continue.',
            ],
          },
        ],
      },
      {
        id: 'verify-email',
        title: 'Verify your email',
        blocks: [
          { p: 'We email you a 6-digit verification code. Enter it on the verification screen to confirm your account. If it does not arrive, check your spam folder or use Resend once the timer finishes.' },
          { note: 'If you close the window before verifying, signing in with that email takes you back to the verification step.' },
        ],
      },
      {
        id: 'sign-in',
        title: 'Sign in to the console',
        blocks: [
          { p: 'Click Sign up in the top navigation, then Sign in under the form (“Already have an account?”). Enter your email and password.' },
          { shot: '/docs/login.webp', url: '/login', alt: 'The Sign in to Inferxe form, open over the homepage' },
          { p: `You land on the Inferxe console overview (${CONSOLE}), which links to every section of your workspace.` },
          { shot: '/docs/console-overview.webp', url: '/dashboard/app', alt: 'The console overview for a new account' },
        ],
      },
      {
        id: 'explore',
        title: 'Explore GPUs and models',
        blocks: [
          { p: 'Open the GPU marketplace to see the GPU capacity on offer, and the LLM catalog for open-weight model specifications.' },
          { shot: '/docs/gpus.webp', url: '/dashboard/app/gpus', alt: 'The GPU marketplace' },
          { p: 'The catalog includes a GPU memory estimator (Estimate fit) to check whether a model fits a GPU before you plan anything. See Choosing a GPU for how it works.' },
          { shot: '/docs/models.webp', url: '/dashboard/app/models', alt: 'The LLM catalog with Estimate fit buttons' },
        ],
      },
      {
        id: 'api-key',
        title: 'Create an API key',
        blocks: [
          { p: 'Go to API keys and click Create Demo Key. Copy the key straight away: the full key is shown only once. Store it as an environment variable rather than in your code.' },
          { shot: '/docs/api-keys.webp', url: '/dashboard/app/api-keys', alt: 'The API keys page with no keys yet' },
          { code: 'export INFERXE_API_KEY="<your key>"', lang: 'bash' },
        ],
      },
      {
        id: 'first-request',
        title: 'Send your first request',
        blocks: [
          { p: 'Send a prompt to the inference API with your key as a bearer token:' },
          { code: CURL, lang: 'bash', title: 'cURL' },
          { p: 'You can also try a request from the browser in the Inference playground: paste your key, write a prompt and run it. Full details are in the Inference API reference.' },
          { shot: '/docs/playground.webp', url: '/dashboard/app/playground', alt: 'The Inference playground in demo mode' },
          { note: 'The inference API currently runs in demo mode: replies are simulated rather than generated by a model, but requests still use your key and are recorded in your usage.' },
        ],
      },
      {
        id: 'usage',
        title: 'Check your usage',
        blocks: [
          { p: 'Usage & Analytics shows request, token, latency and spend metrics for the last 24 hours, 7 days or 30 days.' },
          { shot: '/docs/usage.webp', url: '/dashboard/app/usage', alt: 'The Usage & Analytics page' },
          { note: 'In the current demo these figures are illustrative sample metrics, not your account’s real usage.' },
        ],
      },
    ],
  },
  {
    slug: 'console-overview',
    title: 'Console overview',
    lead: 'What each part of the Inferxe console does, and how to read its status labels.',
    sections: [
      {
        id: 'sections',
        title: 'Console sections',
        blocks: [
          { shot: '/docs/console-overview.webp', url: '/dashboard/app', alt: 'The console overview with the sidebar of sections' },
          {
            list: [
              'Overview — a summary of your workspace.',
              'GPU marketplace — GPU capacity that providers have listed.',
              'LLM catalog — open-weight model specifications and the GPU memory estimator.',
              'Inference playground — try the inference API from the browser.',
              'API keys — create and revoke keys for the inference API.',
              'SSH keys — register SSH public keys on your account.',
              'Usage & Analytics — request, token, latency and spend metrics (illustrative in the current demo).',
              'Billing & wallet — your balance and transactions.',
              'Settings and Profile — your name, password and account details.',
            ],
          },
        ],
      },
      {
        id: 'labels',
        title: 'Status labels',
        blocks: [
          { p: 'Some sections show a label so you always know what the data is:' },
          {
            table: {
              head: ['Label', 'Meaning'],
              rows: [
                ['Live', 'Comes from your real account or Inferxe services.'],
                ['Reference', 'Static information, such as model specifications and estimates — not live availability or pricing.'],
                ['Simulated', 'The records are real, but the runtime behind them is simulated, so nothing is provisioned.'],
                ['Unavailable', 'The capability does not exist yet.'],
              ],
            },
          },
        ],
      },
    ],
  },
  {
    slug: 'choosing-a-gpu',
    title: 'Choosing a GPU',
    lead: 'Use the GPU marketplace and the memory estimator to find a GPU that fits your model.',
    sections: [
      {
        id: 'marketplace',
        title: 'GPU marketplace',
        blocks: [
          { p: 'The marketplace lists GPU capacity with its VRAM, architecture, location and status. Filter by hardware family, provider or region, sort by price, and save listings to your wishlist.' },
          { shot: '/docs/gpus.webp', url: '/dashboard/app/gpus', alt: 'The GPU marketplace' },
          { note: 'Until providers publish live capacity, the marketplace shows a clearly labelled sample dataset so you can see how listings look.' },
        ],
      },
      {
        id: 'estimator',
        title: 'GPU memory estimator',
        blocks: [
          { p: 'In the LLM catalog, click Estimate fit on a model. The estimator sizes it as model weights plus KV cache plus runtime overhead, and compares that with 90% of each GPU’s memory.' },
          { shot: '/docs/models.webp', url: '/dashboard/app/models', alt: 'The LLM catalog' },
          { note: 'This is a rough planning figure, not a guarantee. The decode speed shown is a theoretical upper bound from memory bandwidth, not a benchmark.' },
        ],
      },
    ],
  },
  {
    slug: 'ssh-keys',
    title: 'SSH keys',
    lead: 'Register SSH public keys on your Inferxe account.',
    sections: [
      {
        id: 'add-key',
        title: 'Add a key',
        blocks: [
          { p: 'Open SSH keys in the console, click Add Public SSH Key and paste the contents of your public key file. Only ever share the public key (the .pub file), never the private one.' },
          { shot: '/docs/ssh-keys.webp', url: '/dashboard/app/ssh-keys', alt: 'The SSH Public Keys page' },
          { note: 'In the current demo, registered keys are stored in your browser session.' },
          { code: 'ssh-keygen -t ed25519 -C "you@company.com"\ncat ~/.ssh/id_ed25519.pub', lang: 'bash', title: 'Create a key pair' },
        ],
      },
      {
        id: 'notebooks',
        title: 'Notebook sessions',
        blocks: [
          { note: 'Notebook sessions are records on your account and their runtime is simulated: no GPU, Jupyter server or SSH server is created yet, so there is nothing to connect to.' },
        ],
      },
    ],
  },
  {
    slug: 'inference-api',
    title: 'Inference API',
    lead: 'Send a prompt and get a completion with one authenticated POST request.',
    sections: [
      {
        id: 'endpoint',
        title: 'Endpoint and authentication',
        blocks: [
          { code: 'POST /api/v1/inference\nAuthorization: Bearer <INFERXE_API_KEY>\nContent-Type: application/json', lang: 'http' },
          { p: 'Use a key from the API keys page — not your console sign-in. The API keys page shows the full endpoint URL for your account.' },
        ],
      },
      {
        id: 'request',
        title: 'Request body',
        blocks: [
          {
            table: {
              head: ['Field', 'Type', 'Description'],
              rows: [
                ['prompt', 'string, required', 'The text to send to the model.'],
                ['max_tokens', 'integer, 1–4096', 'Optional. Maximum tokens to generate.'],
                ['temperature', 'number, 0–2', 'Optional. Higher values give more varied output.'],
              ],
            },
          },
          { note: 'The service currently chooses the model itself; a model name in the request is not used. Every response reports the model that actually ran.' },
        ],
      },
      {
        id: 'response',
        title: 'Response',
        blocks: [{ code: RESPONSE, lang: 'json' }],
      },
      {
        id: 'examples',
        title: 'Examples',
        blocks: [
          { code: CURL, lang: 'bash', title: 'cURL' },
          { code: PYTHON, lang: 'python', title: 'Python' },
          { p: 'Or try it without code in the Inference playground:' },
          { shot: '/docs/playground.webp', url: '/dashboard/app/playground', alt: 'The Inference playground' },
        ],
      },
      {
        id: 'errors',
        title: 'Errors',
        blocks: [
          {
            table: {
              head: ['Status', 'Meaning'],
              rows: [
                ['401', 'The API key was rejected: it may be invalid, revoked or expired.'],
                ['403', 'This account is not allowed to run inference.'],
                ['422', 'The request body is invalid — check the fields above.'],
                ['429', 'Rate limited. Wait a moment and try again.'],
                ['502 / 503', 'The inference service or its model provider is temporarily unavailable.'],
                ['504', 'The model provider timed out. Try again.'],
              ],
            },
          },
        ],
      },
    ],
  },
  {
    slug: 'api-keys',
    title: 'API keys',
    lead: 'Create, store and revoke the keys that authenticate inference requests.',
    sections: [
      {
        id: 'create',
        title: 'Create a key',
        blocks: [
          { p: 'On the API keys page, click Create Demo Key and copy the key immediately. The full key is shown only once; afterwards the console shows only a masked version.' },
          { shot: '/docs/api-keys.webp', url: '/dashboard/app/api-keys', alt: 'The API keys page' },
        ],
      },
      {
        id: 'store',
        title: 'Keep keys safe',
        blocks: [
          {
            list: [
              'Store keys in environment variables or a secrets manager, never in source code or client-side apps.',
              'Use separate keys for separate apps, so you can revoke one without affecting the others.',
              'Revoke a key immediately if you think it has leaked.',
            ],
          },
        ],
      },
      {
        id: 'revoke',
        title: 'Revoke a key',
        blocks: [{ p: 'Revoke a key from the API keys page. Requests using it are then rejected with a 401 error.' }],
      },
    ],
  },
  {
    slug: 'billing',
    title: 'Billing & wallet',
    lead: 'How the wallet and usage charges work today.',
    sections: [
      {
        id: 'wallet',
        title: 'Wallet',
        blocks: [
          { p: 'Billing & wallet shows your balance and transaction history. Add money credits your wallet straight away as a demo — no real payment is taken, and real payments are not available yet.' },
          { shot: '/docs/billing.webp', url: '/dashboard/app/billing', alt: 'The Billing & wallet page' },
        ],
      },
      {
        id: 'pricing',
        title: 'Inference pricing',
        blocks: [
          { p: 'Pricing is not configured yet. Inference requests are recorded without a cost and are not charged to your wallet, so the console shows “Pricing not configured” instead of a number.' },
        ],
      },
    ],
  },
  {
    slug: 'faq',
    title: 'FAQ',
    lead: 'Short answers to common questions.',
    sections: [
      {
        id: 'in-console',
        title: 'More answers in the console',
        blocks: [
          { p: 'Signed-in users can open the FAQ & Support Hub from Help in the console, with searchable answers by category.' },
          { shot: '/docs/help.webp', url: '/dashboard/app/help', alt: 'The FAQ & Support Hub in the console' },
        ],
      },
      {
        id: 'which-model',
        title: 'Which model answers my requests?',
        blocks: [{ p: 'The inference service currently chooses the model. Every response reports the model that actually ran.' }],
      },
      {
        id: 'deploy',
        title: 'Can I deploy a model on a GPU?',
        blocks: [{ p: 'Not yet. Deployment provisioning is not available; the Deployments page shows any records on your account, read-only.' }],
      },
      {
        id: 'playground',
        title: 'Why is the playground disabled?',
        blocks: [{ p: 'It runs only when the inference service reports that its model provider is configured. When it is not, running is disabled and the console says why. Nothing is ever simulated.' }],
      },
      {
        id: 'account',
        title: 'How do I change my name or password?',
        blocks: [{ p: 'In Settings you can edit your display name and change your password. Your sign-in email cannot be changed from the console.' }],
      },
    ],
  },
  {
    slug: 'support',
    title: 'Support',
    lead: 'Get help from the Inferxe team.',
    sections: [
      {
        id: 'contact',
        title: 'Contact us',
        blocks: [
          { p: 'Use the Contact page to reach the team for support, early access or partnerships. Every request is read and answered by a person.' },
          { shot: '/docs/contact.webp', url: '/contact', alt: 'The Contact page' },
          { p: 'Signed-in users can also open Help in the console for answers and the assistant.' },
        ],
      },
    ],
  },
]

export const DOC_GROUPS: DocGroup[] = [
  {
    title: 'Getting started',
    items: [
      { slug: 'quick-start', title: 'Quick Start Guide' },
      { slug: 'console-overview', title: 'Console overview' },
      { slug: 'billing', title: 'Billing & wallet' },
    ],
  },
  {
    title: 'Guides',
    items: [
      { slug: 'choosing-a-gpu', title: 'Choosing a GPU' },
      { slug: 'ssh-keys', title: 'SSH keys' },
      { slug: 'deployments', title: 'Deploying models', soon: true },
    ],
  },
  {
    title: 'API reference',
    items: [
      { slug: 'inference-api', title: 'Inference API' },
      { slug: 'api-keys', title: 'API keys' },
      { slug: 'python-sdk', title: 'Python SDK', soon: true },
    ],
  },
  {
    title: 'Resources',
    items: [
      { slug: 'faq', title: 'FAQ' },
      { slug: 'support', title: 'Support' },
    ],
  },
]

export const DOCS_UPDATED = 'December 2026'
