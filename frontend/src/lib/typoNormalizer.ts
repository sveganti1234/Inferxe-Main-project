/**
 * Lightweight domain-safe typo normalizer for Inferxe chatbot inputs.
 * Corrects common spelling mistakes and chat shorthands without altering
 * model numbers (14B, 70B), GPU identifiers (H100, RTX 9090), or URL paths (/llm).
 */

const SHORTHAND_TYPOS: Record<string, string> = {
  hw: 'how',
  wat: 'what',
  wht: 'what',
  wch: 'which',
  whch: 'which',
  dta: 'data',
  wrk: 'work',
  wrks: 'works',
  rulz: 'rules',
  trms: 'terms',
  logn: 'login',
  lgn: 'login',
  keyy: 'key',
  modl: 'model',
  modle: 'model',
  modls: 'models',
  cach: 'cache',
  aces: 'access',
  acess: 'access',
  accses: 'access',
  plz: 'please',
  pls: 'please',
  thx: 'thanks',
  thnx: 'thanks',
  choclate: 'chocolate',
  chocolat: 'chocolate',
  recpe: 'recipe',
}

const SKIP_EXACT_WORDS = new Set([
  'bake', 'cake', 'cook', 'cooking', 'chocolate', 'choclate', 'recipe', 'pizza',
  'pasta', 'dinner', 'weather', 'sport', 'sports', 'movie', 'song', 'poem', 'joke',
  'fast', 'code', 'free', 'real', 'live', 'best', 'good', 'does', 'that', 'this',
  'with', 'from', 'have', 'will', 'your', 'when', 'they', 'them', 'than', 'then',
  'also', 'more', 'some', 'very', 'only', 'much', 'many', 'both', 'each', 'like',
  'need', 'want', 'tell', 'give', 'show', 'know', 'here', 'there', 'into', 'about',
])

const DOMAIN_TYPO_VOCAB = [
  'access', 'account', 'admin', 'administrator', 'affects', 'affect', 'analytics',
  'analysis', 'available', 'balance', 'billing', 'binding', 'browse', 'cache',
  'calculate', 'calculator', 'catalog', 'catalogue', 'chatbot', 'compare',
  'comparison', 'compliance', 'console', 'contact', 'cookie', 'cookies', 'cost',
  'costs', 'create', 'credits', 'customer', 'customers', 'dashboard', 'data',
  'delete', 'demo', 'deploy', 'deployment', 'deployments', 'developer',
  'difference', 'disabled', 'disclaimer', 'documentation', 'endpoint', 'estimate',
  'example', 'examples', 'explain', 'feature', 'features', 'find', 'fine',
  'forgot', 'funds', 'gateway', 'general', 'generate', 'guarantee', 'guaranteed',
  'guide', 'hardware', 'hello', 'help', 'hourly', 'india', 'inference', 'inferxe',
  'infrastructure', 'instance', 'instances', 'legal', 'limits', 'listed', 'llama',
  'login', 'logout', 'manage', 'marketplace', 'memory', 'mistral', 'model',
  'models', 'money', 'navigate', 'notifications', 'nvidia', 'openai', 'open',
  'overview', 'owner', 'owners', 'owns', 'package', 'pages', 'password', 'payment',
  'payments', 'performance', 'platform', 'playground', 'policies', 'policy',
  'portal', 'price', 'prices', 'pricing', 'privacy', 'properly', 'provider',
  'providers', 'provision', 'provisioning', 'python', 'quantization', 'quantized',
  'qwen', 'rate', 'rates', 'reasoning', 'recommend', 'register', 'rent', 'rental',
  'reserve', 'reset', 'residency', 'right', 'rights', 'route', 'routing', 'rule',
  'rules', 'security', 'server', 'service', 'services', 'settings', 'setup',
  'sign', 'signin', 'signout', 'signup', 'sizing', 'specification',
  'specifications', 'specs', 'speed', 'spot', 'start', 'started', 'storage',
  'stored', 'suitable', 'support', 'supported', 'team', 'terms', 'thanks',
  'token', 'tokens', 'topup', 'training', 'tuning', 'unlawful', 'usage', 'user',
  'users', 'using', 'vram', 'wallet', 'warranty', 'website', 'websites', 'what',
  'where', 'which', 'work', 'working', 'works',
]

const VOCAB_SET = new Set(DOMAIN_TYPO_VOCAB)

function levenshtein(a: string, b: string): number {
  const m = a.length
  const n = b.length
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j)
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]
    dp[0] = i
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j]
      if (a[i - 1] === b[j - 1]) {
        dp[j] = prev
      } else {
        dp[j] = 1 + Math.min(prev, dp[j], dp[j - 1])
      }
      prev = tmp
    }
  }
  return dp[n]
}

export function normalizeQueryTypos(query: string): string {
  if (!query) return ''
  return query.replace(/(?<![a-zA-Z0-9/])[a-zA-Z0-9/_-]+/g, (core: string) => {
    const low = core.toLowerCase()

    // Preserve URL paths and alphanumeric model/GPU tokens (e.g. /llm, h100, 14b, 9090)
    if (low.startsWith('/') || /\d/.test(low)) {
      return core
    }
    if (SHORTHAND_TYPOS[low]) {
      return SHORTHAND_TYPOS[low]
    }
    if (low.length < 4 || VOCAB_SET.has(low) || SKIP_EXACT_WORDS.has(low)) {
      return core
    }

    let bestWord = ''
    let bestScore = 0
    for (const cand of DOMAIN_TYPO_VOCAB) {
      if (Math.abs(cand.length - low.length) > 2) continue
      const maxLen = Math.max(cand.length, low.length)
      const dist = levenshtein(low, cand)
      // Require edit distance <= 2 and high similarity (>= 0.78), and matching first char for 4-char words
      const ratio = 1 - dist / maxLen
      if (dist <= 2 && ratio >= 0.78 && (maxLen > 4 || cand[0] === low[0])) {
        if (ratio > bestScore) {
          bestScore = ratio
          bestWord = cand
        }
      }
    }
    return bestWord || core
  })
}
