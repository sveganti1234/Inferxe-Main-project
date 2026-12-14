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
  // Customer portal & GPU operations shorthands / common typos
  bal: 'balance',
  txn: 'transaction',
  txns: 'transactions',
  transac: 'transaction',
  transactn: 'transaction',
  amt: 'amount',
  oder: 'order',
  oders: 'orders',
  ordr: 'order',
  ordrs: 'orders',
  odrs: 'orders',
  purchse: 'purchase',
  prchs: 'purchase',
  paymnt: 'payment',
  pymnt: 'payment',
  paymt: 'payment',
  wlt: 'wallet',
  walet: 'wallet',
  wlet: 'wallet',
  rewad: 'reward',
  rewads: 'rewards',
  rwds: 'rewards',
  discnt: 'discount',
  dscnt: 'discount',
  cpn: 'coupon',
  cpns: 'coupons',
  coupn: 'coupon',
  coupns: 'coupons',
  refnd: 'refund',
  rfnd: 'refund',
  cncl: 'cancel',
  cancle: 'cancel',
  hist: 'history',
  hrs: 'hours',
  hr: 'hour',
  usg: 'usage',
  spnd: 'spend',
  chckout: 'checkout',
  chkout: 'checkout',
  invoic: 'invoice',
  pnts: 'points',
  elgble: 'eligible',
  staus: 'status',
  statuz: 'status',
  faild: 'failed',
  pendng: 'pending',
  compltd: 'completed',
  recnt: 'recent',
  currnt: 'current',
  prev: 'previous',
  mnthly: 'monthly',
  totl: 'total',
  ur: 'your',
}

const SKIP_EXACT_WORDS = new Set([
  'bake', 'cake', 'cook', 'cooking', 'chocolate', 'choclate', 'recipe', 'pizza',
  'pasta', 'dinner', 'weather', 'sport', 'sports', 'movie', 'song', 'poem', 'joke',
  'fast', 'code', 'free', 'real', 'live', 'best', 'good', 'does', 'that', 'this',
  'with', 'from', 'have', 'will', 'your', 'when', 'they', 'them', 'than', 'then',
  'also', 'more', 'some', 'very', 'only', 'much', 'many', 'both', 'each', 'like',
  'need', 'want', 'tell', 'give', 'show', 'know', 'here', 'there', 'into', 'about',
  'past', 'last', 'four', 'said', 'play', 'usd',
])

const DOMAIN_TYPO_VOCAB = [
  'access', 'account', 'active', 'admin', 'administrator', 'affects', 'affect',
  'amount', 'amounts', 'analytics', 'analysis', 'applied', 'apply', 'archived',
  'available', 'balance', 'billed', 'billing', 'binding', 'browse', 'budget',
  'cache', 'calculate', 'calculator', 'cancel', 'cancellation', 'cancelled', 'card',
  'cards', 'catalog', 'catalogue', 'charged', 'charges', 'chatbot', 'checkout',
  'code', 'codes', 'compare', 'comparison', 'completed', 'compliance', 'confirm',
  'confirmed', 'console', 'contact', 'cookie', 'cookies', 'cost', 'costs',
  'coupon', 'coupons', 'create', 'creator', 'credits', 'current', 'customer',
  'customers', 'dashboard', 'data', 'debit', 'debits', 'delete', 'demo', 'deploy',
  'deployment', 'deployments', 'details', 'developer', 'difference', 'disabled',
  'disclaimer', 'discount', 'discounts', 'documentation', 'earned', 'eligibility',
  'eligible', 'endpoint', 'estimate', 'example', 'examples', 'expired', 'explain',
  'failed', 'feature', 'features', 'find', 'fine', 'forgot', 'friend', 'funds',
  'gateway', 'general', 'generate', 'guarantee', 'guaranteed', 'guide', 'hardware',
  'hello', 'help', 'history', 'hour', 'hourly', 'hours', 'india', 'inference',
  'inferxe', 'infrastructure', 'instance', 'instances', 'invoice', 'invoices',
  'launch', 'legal', 'limits', 'listed', 'llama', 'login', 'logout', 'manage',
  'marketplace', 'memory', 'mistral', 'model', 'models', 'money', 'month',
  'monthly', 'navigate', 'notifications', 'nvidia', 'offer', 'offers', 'openai',
  'open', 'order', 'orders', 'overview', 'owner', 'owners', 'owns', 'package',
  'pages', 'paid', 'password', 'pay', 'paying', 'payment', 'payments', 'pending',
  'performance', 'plan', 'plans', 'platform', 'playground', 'point', 'points',
  'policies', 'policy', 'portal', 'previous', 'price', 'prices', 'pricing',
  'privacy', 'promo', 'promotion', 'promotions', 'properly', 'provider',
  'providers', 'provision', 'provisioning', 'purchase', 'purchased', 'purchases',
  'python', 'quantization', 'quantized', 'qwen', 'rate', 'rates', 'reasoning',
  'recent', 'recharge', 'recommend', 'redeem', 'redeemed', 'redemption', 'referral',
  'referrals', 'refund', 'refunded', 'refunds', 'register', 'remaining', 'rent',
  'rental', 'reserve', 'reserved', 'reset', 'residency', 'reward', 'rewards',
  'right', 'rights', 'route', 'routing', 'rule', 'rules', 'running', 'runtime',
  'save', 'saved', 'saving', 'savings', 'security', 'server', 'service', 'services',
  'session', 'sessions', 'settings', 'setup', 'sign', 'signin', 'signout',
  'signup', 'sizing', 'specification', 'specifications', 'specs', 'speed', 'spend',
  'spending', 'spent', 'spot', 'start', 'started', 'status', 'storage', 'stored',
  'suitable', 'summary', 'support', 'supported', 'team', 'terms', 'thanks', 'today',
  'token', 'tokens', 'topup', 'topups', 'total', 'totals', 'training',
  'transaction', 'transactions', 'trend', 'trends', 'trial', 'tuning', 'unlawful',
  'uptime', 'usage', 'used', 'user', 'users', 'using', 'verified', 'vram',
  'wallet', 'warranty', 'website', 'websites', 'what', 'where', 'which', 'work',
  'working', 'works', 'yesterday',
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
