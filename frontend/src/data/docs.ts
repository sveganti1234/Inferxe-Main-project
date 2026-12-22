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

export type DocProduct = 'gpu' | 'llm'

export interface DocGroup {
  title: string
  /** Shown only under this product's tab; no product = shared by both. */
  product?: DocProduct
  items: { slug: string; title: string; soon?: boolean }[]
}

const CONSOLE = '/dashboard/app'

// The OpenAI-compatible request the LLM portal's API Keys page shows.
const CURL = `curl https://<your-inferxe-host>/api/v1/chat/completions \\
  -H "Authorization: Bearer $INFERXE_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "auto", "messages": [{"role": "user", "content": "Hello"}]}'`

const PYTHON = `import os
from openai import OpenAI

client = OpenAI(
    base_url="https://<your-inferxe-host>/api/v1",
    api_key=os.environ["INFERXE_API_KEY"],
)
response = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Explain tensor parallelism in two sentences."}],
    max_tokens=300,
)
print(response.choices[0].message.content)
print(response.usage)  # prompt_tokens, completion_tokens, total_tokens`

const RESPONSE = `{
  "id": "chatcmpl-…",
  "object": "chat.completion",
  "model": "…",
  "provider": "…",
  "choices": [
    {
      "index": 0,
      "message": { "role": "assistant", "content": "Tensor parallelism splits each layer's weights across GPUs…" },
      "finish_reason": "stop"
    }
  ],
  "usage": { "prompt_tokens": 14, "completion_tokens": 52, "total_tokens": 66 },
  "cost": 0.0123,
  "currency": "INR"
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
          { p: 'Open the GPU marketplace in the console to see the GPU capacity on offer.' },
          { shot: '/docs/gpus.webp', url: '/dashboard/app/gpus', alt: 'The GPU marketplace' },
          { p: 'For models, open the LLM catalog in the LLM portal: model specifications and live per-token prices for the models Inferxe serves. See Model catalogue in LLM Docs.' },
          { shot: '/docs/llm-models.webp', url: '/llm/models', alt: 'The LLM catalog in the LLM portal' },
        ],
      },
      {
        id: 'api-key',
        title: 'Create an API key',
        blocks: [
          { p: 'In the LLM portal, open API Keys, click Create API key, name the key and click Create key. Copy it straight away: the full key is shown only once. Store it as an environment variable rather than in your code.' },
          { shot: '/docs/llm-api-keys.webp', url: '/llm/api-keys', alt: 'The API Keys page in the LLM portal with no keys yet' },
          { code: 'export INFERXE_API_KEY="<your key>"', lang: 'bash' },
        ],
      },
      {
        id: 'first-request',
        title: 'Send your first request',
        blocks: [
          { p: 'Send a chat request to the OpenAI-compatible API with your key as a bearer token. "model": "auto" lets Inferxe choose the model:' },
          { code: CURL, lang: 'bash', title: 'cURL' },
          { p: 'You can also try prompts from the browser in the LLM portal’s Playground. Full details are in the Inference API reference.' },
          { shot: '/docs/llm-playground.webp', url: '/llm/playground', alt: 'The Playground in the LLM portal' },
          { note: 'Paid models are charged to your wallet per token; free models cost nothing. See Billing & wallet.' },
        ],
      },
      {
        id: 'usage',
        title: 'Check your usage',
        blocks: [
          { p: 'Billing in the LLM portal shows your credit balance, recorded LLM spend, spend by model and wallet transactions. Orders & History lists every request with its cost.' },
          { shot: '/docs/llm-billing.webp', url: '/llm/billing', alt: 'The Billing & credits page in the LLM portal' },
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
              'Inference playground — try the inference API from the browser.',
              'API keys — create and revoke keys for the inference API.',
              'SSH keys — register SSH public keys on your account.',
              'Usage & Analytics — usage and spend built from your recorded deployments and wallet ledger.',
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
    lead: 'Use the GPU marketplace to find GPU capacity that fits your workload.',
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
    lead: 'An OpenAI-compatible chat completions API: one endpoint and one key for every model Inferxe serves.',
    sections: [
      {
        id: 'endpoint',
        title: 'Endpoint and authentication',
        blocks: [
          { code: 'POST /api/v1/chat/completions\nAuthorization: Bearer <INFERXE_API_KEY>\nContent-Type: application/json', lang: 'http' },
          { p: 'Use a key from API Keys in the LLM portal, not your sign-in. Because the API is OpenAI-compatible, you can point any OpenAI SDK at the base URL https://<your-inferxe-host>/api/v1.' },
          { p: 'Optionally send an Idempotency-Key header: a retried request with the same key is rejected (409) instead of being run and charged twice.' },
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
                ['model', 'string, required', '"auto" lets Inferxe choose; a model name routes it across providers; "<provider>/<model>" uses that provider only.'],
                ['messages', 'array, required', '1–50 messages with role system, user or assistant; at least one user message.'],
                ['max_tokens', 'integer, 1–4096', 'Optional, default 1024. Maximum tokens to generate.'],
                ['temperature', 'number, 0–2', 'Optional, default 0.7. Higher values give more varied output.'],
                ['stream', 'boolean', 'Optional, default false. Stream the reply as server-sent events.'],
                ['route', 'string', 'Optional: "cheapest" (default) or "fastest", when several providers serve the model.'],
              ],
            },
          },
          {
            list: [
              'A conversation can be up to 100,000 characters in total.',
              'User messages can include images (inline PNG, JPEG or WebP; up to 8 images and 8 MB) for models that accept them.',
              'Other OpenAI fields are accepted and ignored.',
            ],
          },
          { note: 'Free models are used only when you name them. "auto" and routing never pick a free model for you.' },
        ],
      },
      {
        id: 'response',
        title: 'Response',
        blocks: [
          { p: 'The response follows the OpenAI chat completion format, plus the provider that answered and what the request cost in INR (cost, input_cost, output_cost, currency). The figures below are an example.' },
          { code: RESPONSE, lang: 'json' },
          { p: 'With "stream": true you receive chat.completion.chunk events. The last event has the usage and cost, followed by data: [DONE].' },
        ],
      },
      {
        id: 'models',
        title: 'List models',
        blocks: [
          { code: 'GET /api/v1/models', lang: 'http' },
          { p: 'Returns every model you can call, including "auto", with its input and output price in INR per 1M tokens. An unknown model name returns 404.' },
        ],
      },
      {
        id: 'examples',
        title: 'Examples',
        blocks: [
          { code: CURL, lang: 'bash', title: 'cURL' },
          { code: PYTHON, lang: 'python', title: 'Python (OpenAI SDK)' },
          { p: 'Or try prompts without code in the LLM portal’s Playground:' },
          { shot: '/docs/llm-playground.webp', url: '/llm/playground', alt: 'The Playground in the LLM portal' },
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
                ['401', 'The API key is missing or was rejected: it may be invalid, revoked or expired.'],
                ['402', 'Not enough available wallet credits for a paid model. Nothing is charged; add credits and try again.'],
                ['403', 'The key is not allowed to run inference.'],
                ['404', 'Unknown model. List models with GET /api/v1/models.'],
                ['409', 'The Idempotency-Key was already used.'],
                ['422', 'The request body is invalid — check the fields above.'],
                ['429', 'Rate limited. Wait (see the Retry-After header) and try again.'],
                ['502', 'Every provider tried for the model failed.'],
                ['503', 'The model or its provider is not enabled, or the service is busy. Try again.'],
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
          { p: 'In the LLM portal, open API Keys and click Create API key. Give the key a name, click Create key, then Copy key. This is the only time the full key is shown: Inferxe stores only a hash.' },
          { shot: '/docs/llm-api-keys.webp', url: '/llm/api-keys', alt: 'The API Keys page in the LLM portal' },
          { p: 'One key works for every model and provider on Inferxe. Requests made with a key are billed to your account. Keys start with inf_live_.' },
        ],
      },
      {
        id: 'list',
        title: 'Your keys',
        blocks: [
          { p: 'The list shows each key’s name, when it was created, when it was last used and whether it is Active or Revoked. The same keys appear on the API Keys page of the GPU console.' },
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
        blocks: [{ p: 'Click Revoke next to a key and confirm with Revoke key. Requests using it are rejected immediately with a 401 error. This cannot be undone.' }],
      },
    ],
  },
  {
    slug: 'billing',
    title: 'Billing & wallet',
    lead: 'How your wallet works and how model calls are charged per token.',
    sections: [
      {
        id: 'wallet',
        title: 'Wallet',
        blocks: [
          { p: 'Your account has one wallet of credits in INR. Top it up with Add credits on the Billing page of the LLM portal (or Billing & wallet in the GPU console). Where online payments are enabled you pay with Paytm, and credits are added once Paytm confirms the payment. Where demo top-ups are enabled, credits are added without a payment.' },
          { shot: '/docs/llm-billing.webp', url: '/llm/billing', alt: 'The Billing & credits page in the LLM portal' },
        ],
      },
      {
        id: 'tokens',
        title: 'Per-token billing',
        blocks: [
          { p: 'Each model has an input and an output rate in INR per 1M tokens, with Inferxe’s commission included. A request costs its input tokens at the input rate plus its output tokens at the output rate. Free models cost ₹0.' },
          {
            list: [
              'Before a paid model is called, Inferxe holds the most the request could cost on your wallet.',
              'When the reply finishes, the actual cost is charged once and the rest of the hold is released.',
              'If your balance cannot cover a paid request, it is refused with 402 and nothing is charged.',
            ],
          },
          { p: 'Rates are on the Pricing page. Every API response includes what the request cost. Usage & billing in LLM Docs covers holds, top-ups, history and low-balance notifications in detail.' },
          { note: 'Monthly spending limits are not enforced yet: a limit you save on the Billing page is stored, but requests are not stopped when you pass it.' },
        ],
      },
      {
        id: 'history',
        title: 'Where to see charges',
        blocks: [
          { p: 'Billing in the LLM portal shows recorded LLM spend, spend by model and every wallet transaction. Orders & History lists each request with its cost.' },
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
        blocks: [{ p: 'The one you name in the model field. With "auto", Inferxe chooses. Every response reports the model and provider that answered.' }],
      },
      {
        id: 'deploy',
        title: 'Can I deploy a model on a GPU?',
        blocks: [{ p: 'Not yet. Deployment provisioning is not available; the Deployments page shows any records on your account, read-only.' }],
      },
      {
        id: 'playground',
        title: 'Why is the playground disabled?',
        blocks: [{ p: 'The Playground answers only when a model provider is configured on the server; otherwise it says Chat is unavailable. If the server runs in demo mode, the Playground says so and its replies are simulated.' }],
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

  // LLM portal (/llm). Screenshots: public/docs/llm-*.webp, captured from the portal (account name hidden).
  {
    slug: 'llm-overview',
    title: 'LLM portal overview',
    lead: 'The LLM portal is where you browse models, try them in the Playground, create API keys and manage credits.',
    sections: [
      {
        id: 'open',
        title: 'Open the portal',
        blocks: [
          { p: 'Go to /llm. If you are not signed in, you are taken to the sign-in screen and returned to the portal afterwards.' },
          { p: 'The first time you open it, the portal asks which account to use: Continue as <your name>, or Use another account.' },
        ],
      },
      {
        id: 'sections',
        title: 'Portal sections',
        blocks: [
          {
            list: [
              'Overview — your credit balance and inference activity.',
              'LLM Catalog — model specifications and live prices for the models Inferxe serves.',
              'Wishlist — models you have saved.',
              'Playground — chat with the models from the browser.',
              'API Keys — create and revoke keys for the OpenAI-compatible API.',
              'Orders & History — your inference records, usage costs and wallet activity.',
              'Billing — credits, LLM spend, per-token pricing and transactions.',
              'Settings & Account — your account details.',
              'Support — support requests are not open yet.',
            ],
          },
        ],
      },
      {
        id: 'dashboard',
        title: 'The overview page',
        blocks: [
          { shot: '/docs/llm-overview.webp', url: '/llm', alt: 'The LLM portal overview' },
          { p: 'The overview shows your credit balance (in INR, with a Low balance tag and an Add credits link), your recorded spend, tokens used and requests, and your top models. These figures come from your account.' },
          { note: 'The “Spend and tokens per day” chart and “Recent requests” stay empty for now. The portal never shows sample figures.' },
        ],
      },
      {
        id: 'api',
        title: 'Calling models from code',
        blocks: [
          { p: 'Keys from the portal’s API Keys page work with the OpenAI-compatible API. Use "model": "auto" to let Inferxe choose, or a model name from the catalogue:' },
          { code: CURL, lang: 'bash', title: 'cURL' },
          { p: 'Requests made with a key are billed to your account.' },
        ],
      },
    ],
  },
  {
    slug: 'llm-models',
    title: 'Model catalogue',
    lead: 'Browse and compare models, and see live prices for the ones Inferxe serves.',
    sections: [
      {
        id: 'browse',
        title: 'Browse and search',
        blocks: [
          { p: 'The LLM Catalog (/llm/models) lists models with their parameters, family, weights size and KV cache per token. Search by model, family or architecture, or filter by family.' },
          { p: 'For each model Inferxe serves, the card shows the cheapest live input and output price per 1M tokens and a Try in Playground button. Other models show “Not served on Inferxe yet”.' },
          { shot: '/docs/llm-models.webp', url: '/llm/models', alt: 'The LLM catalog' },
          { note: 'Model sizes are static reference figures. Prices are live from the gateway.' },
        ],
      },
      {
        id: 'compare',
        title: 'Compare models',
        blocks: [{ p: 'Click Compare on up to three models to see their family, parameters, architecture and KV cache per token side by side. You can also save a model to your Wishlist.' }],
      },
      {
        id: 'details',
        title: 'Model details',
        blocks: [
          { p: 'Open a model to see its description, endpoint, an API usage example, its price per 1M tokens from each provider (the cheapest is tagged) and its details. Details that are not known are shown as “Not verified”. Try it out opens the Playground with that model pinned.' },
          { note: 'Models that Inferxe does not serve have no endpoint or price; their details are for planning a self-hosted deployment. The Deploy button opens the GPU console, where deploying a model is not available yet.' },
        ],
      },
    ],
  },
  {
    slug: 'llm-playground',
    title: 'Playground',
    lead: 'Chat with the models Inferxe serves, from the browser.',
    sections: [
      {
        id: 'routing',
        title: 'Automatic routing or a pinned model',
        blocks: [
          { p: 'By default, auto routing picks a model for each message. To use one model, click Try in Playground in the catalogue; the Playground then says which model it is pinned to.' },
          { p: 'Each reply shows the provider, the model that answered and the tokens it used.' },
          { shot: '/docs/llm-playground.webp', url: '/llm/playground', alt: 'The Playground with suggested prompts' },
        ],
      },
      {
        id: 'chat',
        title: 'Sending messages',
        blocks: [
          { p: 'Pick a suggested prompt or type your own and press Enter. Use Stop to end a reply early and New chat to start again.' },
          {
            table: {
              head: ['Limit', 'Value'],
              rows: [
                ['Message length', '4,000 characters'],
                ['Messages per conversation', '20'],
                ['Conversation length', '100,000 characters'],
                ['Reply length', '1,024 tokens'],
              ],
            },
          },
          { note: 'Conversations are not saved. Do not share passwords or personal data. There are no temperature or system-prompt controls yet.' },
        ],
      },
      {
        id: 'errors',
        title: 'When the Playground cannot answer',
        blocks: [
          {
            table: {
              head: ['Message', 'Meaning'],
              rows: [
                ['Demo mode', 'The server has no model key, so replies are simulated and no model is called.'],
                ['Chat is unavailable', 'No model provider is configured on the server.'],
                ['Insufficient wallet credits', 'Add credits in Billing to continue.'],
                ['Too many requests', 'Wait a moment and try again.'],
                ['Took too long', 'The model timed out. Try again.'],
              ],
            },
          },
        ],
      },
    ],
  },
  {
    slug: 'llm-usage-billing',
    title: 'Usage & billing',
    lead: 'How model calls use tokens, how they are charged to your wallet, and where to follow your usage and spend.',
    sections: [
      {
        id: 'tokens',
        title: 'Token usage',
        blocks: [
          { p: 'Every model call is measured in tokens, the pieces of text a model reads and writes. Each request has two counts:' },
          {
            table: {
              head: ['Count', 'What it measures'],
              rows: [
                ['Input tokens', 'Everything you send: system, user and earlier assistant messages in the conversation.'],
                ['Output tokens', 'The reply the model generates, up to your max_tokens (default 1,024).'],
              ],
            },
          },
          { p: 'Both counts appear in each API response (usage.prompt_tokens and usage.completion_tokens), under each Playground reply, and in your usage history.' },
          { note: 'Because input tokens include the whole conversation, every new message in a long chat costs more input tokens than the one before. Start a new chat when the earlier context is no longer needed.' },
        ],
      },
      {
        id: 'charges',
        title: 'Input and output billing',
        blocks: [
          { p: 'Each model has two rates, in INR per 1 million tokens: one for input and one for output. A request costs:' },
          { code: 'cost = input tokens × input rate ÷ 1,000,000\n     + output tokens × output rate ÷ 1,000,000', lang: 'text', title: 'Cost of one request' },
          { p: 'For example, this is the share of each rate that a request uses:' },
          {
            table: {
              head: ['Input tokens', 'Output tokens', 'Cost'],
              rows: [
                ['1,000', '500', '0.001 × input rate + 0.0005 × output rate'],
                ['10,000', '1,000', '0.01 × input rate + 0.001 × output rate'],
                ['100,000', '4,000', '0.1 × input rate + 0.004 × output rate'],
              ],
            },
          },
          { p: 'Free models have both rates at ₹0, so their requests cost nothing. Current rates for every model are on the Pricing page.' },
        ],
      },
      {
        id: 'deductions',
        title: 'Wallet deductions',
        blocks: [
          { p: 'Paid model calls are paid from your wallet credits, in INR, in two steps:' },
          {
            list: [
              'Hold — before the model is called, Inferxe sets aside the most the request could cost: your prompt plus max_tokens of output, at the price of the most expensive provider that might answer.',
              'Charge — when the reply finishes, the actual cost is charged once and the rest of the hold is released.',
            ],
          },
          { p: 'Only the final charge appears in your wallet transactions, as a Usage charge with the model in its description. Requests to free models are never held.' },
          {
            table: {
              head: ['What happens', 'What you pay'],
              rows: [
                ['The reply completes', 'The cost of the input and output tokens used.'],
                ['Every provider fails or times out before replying', 'Nothing. The hold is released.'],
                ['You stop a streamed reply, or it breaks part-way', 'You may be charged for the tokens already generated.'],
                ['The request is refused (for example, not enough credits)', 'Nothing.'],
              ],
            },
          },
          { note: 'A lower max_tokens means a smaller hold, so less of your balance is set aside while a request runs.' },
          { shot: '/docs/llm-billing.webp', url: '/llm/billing', alt: 'Recorded LLM spend and LLM spend by model on the Billing page' },
        ],
      },
      {
        id: 'insufficient',
        title: 'Insufficient balance',
        blocks: [
          { p: 'If your available balance cannot cover the hold for a paid request, the request is refused before any model is called and nothing is charged.' },
          {
            table: {
              head: ['Where', 'What you see'],
              rows: [
                ['API', 'HTTP 402, with a message that your available wallet balance is insufficient.'],
                ['Playground', '“Insufficient wallet credits. Add credits in Billing to continue.”'],
              ],
            },
          },
          { p: 'Available balance is your balance minus anything currently held, so holds for running requests or GPU workloads also count. Add credits and send the request again. Free models keep working at ₹0.' },
        ],
      },
      {
        id: 'top-ups',
        title: 'Top-ups',
        blocks: [
          { p: 'Click Add credits on the Billing page (or in the portal sidebar). Pick a quick amount — ₹250, ₹500, ₹1,000 or ₹5,000 — or type your own.' },
          {
            table: {
              head: ['Method', 'How it works'],
              rows: [
                ['Pay with Paytm', 'Shown when online payments are enabled. You pay in INR through Paytm; credits are added only after Paytm confirms the payment succeeded, and a payment is never credited twice.'],
                ['Add credits (demo top-up)', 'Works only where Inferxe has enabled self-service top-ups; otherwise it is refused. Credits are added without a payment.'],
              ],
            },
          },
          {
            list: [
              'Your wallet is always in INR. Demo top-ups can also be entered in USD, EUR, GBP or AED; the dialog shows the INR amount you will receive at a fixed rate.',
              'The dialog shows the most you can add at a time.',
              'Every top-up appears in Wallet transactions; Paytm attempts also appear under Payment gateway orders.',
              'Credits cannot be withdrawn. Refunds are issued by the Inferxe team.',
            ],
          },
        ],
      },
      {
        id: 'history',
        title: 'Usage history',
        blocks: [
          { p: 'Billing (/llm/billing) shows your spend and every wallet movement:' },
          {
            table: {
              head: ['Section', 'What it shows'],
              rows: [
                ['Recorded LLM spend', 'Total LLM spend, with the number of requests and tokens.'],
                ['LLM spend by model', 'Requests, tokens (in / out) and cost for each model, across Playground and API key calls.'],
                ['Per-token model pricing', 'Input and output rates per 1M tokens, filterable by All, Paid or Free.'],
                ['Wallet transactions', 'Date, type (Top-up, Usage charge, Refund…), description, amount and balance after. Filter by credits or charges.'],
                ['Payment gateway orders', 'Paytm top-up attempts and their status.'],
              ],
            },
          },
          { p: 'The display currency menu changes only how amounts are shown; your wallet and charges stay in INR.' },
          { p: 'Orders & History (/llm/orders-history) lists every inference request: order ID, model, provider, tokens used, amount and status, with totals for orders, successful and failed requests, tokens and spend. Search by order ID, model or provider, or filter by status, model and provider.' },
          { note: 'Failed requests are listed with 0 tokens and cost ₹0.' },
          { p: 'From code, GET /api/v1/usage returns your totals; add include_records=true for the individual requests (model, provider, tokens, latency, status and cost).' },
        ],
      },
      {
        id: 'notifications',
        title: 'Low-balance notifications',
        blocks: [
          { p: 'Inferxe sends an in-app notification (the bell in the portal) when your balance falls to each of these levels:' },
          {
            table: {
              head: ['Balance', 'Notification'],
              rows: [
                ['₹100 or less', 'Warning'],
                ['₹25 or less', 'Critical'],
                ['₹0 or less', 'Exhausted'],
              ],
            },
          },
          { p: 'Each level notifies you once as your balance drops into it. The levels reset when your balance goes back above ₹100. Notifications are not sent by email.' },
        ],
      },
      {
        id: 'limits',
        title: 'Monthly spending limits',
        blocks: [
          { p: 'The Monthly spend limit card on the Billing page lets you save a monthly amount in INR and an alerts preference.' },
          { note: 'This limit is not enforced yet. Saving it does not stop requests when you pass it and does not send alerts — the only alerts are the low-balance notifications above. Inferxe does not currently cap monthly spend, so keep an eye on your balance and spend.' },
        ],
      },
    ],
  },
  {
    slug: 'llm-pricing',
    title: 'Pricing',
    lead: 'Every model has an input and an output rate per 1 million tokens. Here is how to read, compare and pay them.',
    sections: [
      {
        id: 'per-million',
        title: 'Per-million-token pricing',
        blocks: [
          { p: 'Rates are customer prices in INR per 1 million tokens, with Inferxe’s platform commission already included. You pay for the tokens each request uses.' },
          {
            table: {
              head: ['Rate', 'Applies to'],
              rows: [
                ['Input', 'Tokens you send: your messages and the earlier conversation.'],
                ['Output', 'Tokens the model generates in its reply.'],
              ],
            },
          },
          { p: 'A request’s cost is its input tokens times the input rate plus its output tokens times the output rate, each divided by 1,000,000. Usage & billing has worked examples.' },
          { shot: '/docs/llm-pricing.webp', url: '/llm-pricing', alt: 'Live token rates on the LLM pricing page' },
        ],
      },
      {
        id: 'tiers',
        title: 'Free and paid models',
        blocks: [
          {
            table: {
              head: ['Tier', 'Price', 'Notes'],
              rows: [
                ['Pay-as-you-go', 'Per token, from your credits', 'Paid models. The request is held and charged as described in Usage & billing.'],
                ['Free (dev & testing)', '₹0', 'Shared, rate-limited capacity for development and testing. These include models whose names end in :free.'],
                ['Unpriced', '—', 'No rate is configured, so the model is shown as Unavailable.'],
              ],
            },
          },
          { note: 'Free models are used only when you name them in the model field. "auto" and capability routing always choose a paid model.' },
          { p: 'A model whose provider is not configured is shown with the gateway status “Provider not configured”.' },
        ],
      },
      {
        id: 'compare',
        title: 'Comparing model prices',
        blocks: [
          { p: 'Four places show the same live rates:' },
          {
            table: {
              head: ['Where', 'What you can do'],
              rows: [
                ['Pricing page (/llm-pricing)', 'Public. Switch between input and output rates, search, filter by provider and sort by price (lowest or highest first). Expand a model for both rates, its billing tier, provider, endpoint ID, gateway status and capabilities.'],
                ['LLM Catalog (/llm/models)', 'Each card shows the cheapest input and output rate for the model. Open a model to see its price from every provider, with the cheapest tagged.'],
                ['Billing (/llm/billing)', 'Per-token model pricing for every model, filterable by All, Paid or Free.'],
                ['GET /api/v1/models', 'For code: every model with input_inr_per_1m and output_inr_per_1m.'],
              ],
            },
          },
          { p: 'The same model can be offered by several providers at different prices. Pick the right one with the model field:' },
          {
            table: {
              head: ['model', 'Who answers'],
              rows: [
                ['auto', 'Inferxe picks a paid model and provider.'],
                ['<model>', 'That model, from the cheapest provider by default ("route": "fastest" picks the quickest instead).'],
                ['<provider>/<model>', 'That model, from that provider only, at that provider’s rate.'],
              ],
            },
          },
        ],
      },
      {
        id: 'how-billing-works',
        title: 'How Inferxe billing works',
        blocks: [
          {
            list: [
              'Add credits to your INR wallet from the Billing page.',
              'Send a request. For a paid model, the most it could cost is held on your wallet; free models skip this.',
              'The model replies. The response reports its tokens and cost.',
              'The actual cost is charged once and the rest of the hold is released.',
              'The charge appears in Wallet transactions, LLM spend by model and Orders & History.',
            ],
          },
          { p: 'If your available balance cannot cover the hold, the request is refused with 402 and nothing is charged.' },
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
    product: 'gpu',
    items: [
      { slug: 'choosing-a-gpu', title: 'Choosing a GPU' },
      { slug: 'ssh-keys', title: 'SSH keys' },
      { slug: 'deployments', title: 'Deploying models', soon: true },
    ],
  },
  {
    title: 'LLM portal',
    product: 'llm',
    items: [
      { slug: 'llm-overview', title: 'Overview' },
      { slug: 'llm-models', title: 'Model catalogue' },
      { slug: 'llm-playground', title: 'Playground' },
      { slug: 'llm-fine-tuning', title: 'Fine-tuning', soon: true },
      { slug: 'llm-deployments', title: 'Model deployment', soon: true },
    ],
  },
  {
    title: 'API reference',
    product: 'llm',
    items: [
      { slug: 'inference-api', title: 'Inference API' },
      { slug: 'api-keys', title: 'API keys' },
      { slug: 'python-sdk', title: 'Python SDK', soon: true },
    ],
  },
  {
    title: 'Usage & pricing',
    product: 'llm',
    items: [
      { slug: 'llm-usage-billing', title: 'Usage & billing' },
      { slug: 'llm-pricing', title: 'Pricing' },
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
