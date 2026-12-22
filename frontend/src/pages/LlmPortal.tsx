import { useEffect, useState, type ComponentType } from 'react'
import { LayoutGroup, motion, useReducedMotion } from 'framer-motion'
import { Bookmark, BookOpen, Code2, KeyRound, LogIn, MessagesSquare, ReceiptText, Wallet, type LucideIcon } from 'lucide-react'
import { CtaBand } from '../components/CtaBand'
import { useTick } from '../components/platform/HeroTiles'
import { KeyTile } from '../components/platform/LlmParts'
import { StageStory, type Stage } from '../components/platform/HowParts'
import { PfAmbient, PfHero } from '../components/platform/PfHero'
import { Tilt } from '../components/platform/Tilt'
import { LinkButton } from '../components/ui/Button'
import { Glass } from '../components/ui/Glass'
import { Reveal, Stagger, StaggerItem } from '../components/ui/Reveal'
import { SectionHead } from '../components/ui/SectionHead'
import { usePageMeta } from '../lib/hooks'
import '../styles/platform.css'
import '../styles/product.css'

// Public overview of the signed-in portal at /llm/*. Only describe what that portal actually ships.
// Tile animations show how each portal page behaves; names, numbers and amounts are illustrative examples.
const CATALOGUE = [
  ['Llama 3.1 8B', '₹ / 1M tok'],
  ['Qwen 2.5 7B', '₹ / 1M tok'],
  ['Mistral 7B', '₹ / 1M tok'],
]
function CatalogueTile() {
  const top = useTick(1800) % CATALOGUE.length
  return (
    <div className="pf-tile__rank">
      <p className="pf-tile__mono">
        models · <b>many providers</b>
      </p>
      <ul>
        {CATALOGUE.map(([n, c], i) => (
          <li key={n} className={i === top ? 'is-top' : ''}>
            <span>{n}</span>
            <span>{c}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function WishlistTile() {
  const saved = useTick(900) % (CATALOGUE.length + 3)
  return (
    <div className="pf-tile__rank">
      <p className="pf-tile__mono">
        wishlist · <b>{Math.min(saved, CATALOGUE.length)} saved</b>
      </p>
      <ul>
        {CATALOGUE.map(([n], i) => (
          <li key={n} className={i < saved ? 'is-top' : ''}>
            <span>{n}</span>
            <Bookmark size={13} aria-hidden fill={i < saved ? 'currentColor' : 'none'} />
          </li>
        ))}
      </ul>
    </div>
  )
}

const ANSWER = 'An LLM predicts the next word again and again, so one short prompt can grow into a full answer.'.split(' ')
function PlaygroundTile() {
  const n = useTick(140) % (ANSWER.length + 18)
  return (
    <div className="pf-tile__api">
      <p className="pf-tile__mono">
        <b>you</b> · How does an LLM write text?
      </p>
      <p className="pf-tile__reply">
        {ANSWER.slice(0, n).join(' ')}
        <i className="pf-caret" />
      </p>
    </div>
  )
}


const LOG = [
  ['200', 'llama-3.1-8b', '412 tok'],
  ['200', 'qwen-2.5-7b', '1.2K tok'],
  ['200', 'mistral-7b', '88 tok'],
  ['429', 'llama-3.1-8b', 'retry'],
]
function HistoryTile() {
  const t = useTick(1400)
  const rows = [0, 1, 2].map((k) => LOG[(t + k) % LOG.length])
  return (
    <div className="pf-tile__rank">
      <p className="pf-tile__mono">
        requests · <b>live log</b>
      </p>
      <ul>
        {rows.map(([code, m, tok]) => (
          <motion.li layout key={`${t}-${m}-${code}`} initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} className={code === '200' ? '' : 'is-top'}>
            <span>
              {code} · {m}
            </span>
            <span>{tok}</span>
          </motion.li>
        ))}
      </ul>
    </div>
  )
}

function BillingTile() {
  const spent = useTick(700) % 40
  return (
    <div className="pf-tile__fit">
      <p className="pf-tile__mono">
        wallet · <b>GPU + LLM</b>
      </p>
      <div className="pf-tile__gauge">
        <motion.i animate={{ width: `${100 - spent * 1.5}%` }} transition={{ duration: 0.6 }} />
      </div>
      <p className="pf-tile__big">
        ₹{(500 - spent * 0.25).toFixed(2)} <small>left · charged per token</small>
      </p>
    </div>
  )
}

const FEATURES: { icon: LucideIcon; title: string; body: string; Screen: ComponentType }[] = [
  { icon: BookOpen, title: 'Model catalogue', body: 'Models from several providers in one list, with their price per million tokens.', Screen: CatalogueTile },
  { icon: Bookmark, title: 'Wishlist', body: 'Save the models you want to come back to and compare later.', Screen: WishlistTile },
  { icon: MessagesSquare, title: 'Playground', body: 'Chat with any model in the browser before you write code.', Screen: PlaygroundTile },
  { icon: KeyRound, title: 'API keys', body: 'One key for every model. Shown once; we only keep its hash.', Screen: KeyTile },
  { icon: ReceiptText, title: 'Orders & history', body: 'Every request with its model, tokens, latency, status and cost.', Screen: HistoryTile },
  { icon: Wallet, title: 'Billing', body: 'Pay per token from the same wallet you use for GPUs.', Screen: BillingTile },
]

const STEPS: Stage[] = [
  { icon: LogIn, title: 'Sign in', body: 'Use the same Inferxe account as the GPU portal. No second sign-up.', status: 'live' },
  { icon: Wallet, title: 'Add credit', body: 'Top up your wallet once. GPU rentals and LLM tokens are paid from the same balance.', status: 'live' },
  { icon: MessagesSquare, title: 'Try a model', body: 'Pick a model from the catalogue and chat with it in the playground before you write any code.', status: 'live' },
  { icon: Code2, title: 'Call the API', body: 'Create an API key and call the OpenAI-compatible endpoint from your app. Each request is logged and charged per token.', status: 'live' },
]

function SignInVisual() {
  const chips = ['One Inferxe account', 'GPU portal', 'LLM portal', 'Same sign-in']
  return (
    <div className="hw-vis hw-vis--describe">
      {chips.map((c, i) => (
        <motion.span
          key={c}
          initial={{ opacity: 0, scale: 0.8, y: 8 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          transition={{ delay: 0.1 * i, type: 'spring', stiffness: 380, damping: 22 }}
        >
          {c}
        </motion.span>
      ))}
    </div>
  )
}

function WalletVisual() {
  return (
    <div className="hw-vis hw-vis--adapter">
      <span className="hw-node hw-node--core">
        <Wallet size={14} aria-hidden /> Your wallet
      </span>
      <motion.span className="hw-wire" initial={{ scaleY: 0 }} animate={{ scaleY: 1 }} transition={{ duration: 0.5 }} />
      <div className="hw-adapter__fan">
        {[
          ['GPU portal', 'Hourly GPU rentals'],
          ['LLM portal', 'Per-token usage'],
        ].map(([n, s], i) => (
          <motion.span key={n} className="hw-node hw-node--next" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.35 + i * 0.12 }}>
            {n}
            <small>{s}</small>
          </motion.span>
        ))}
      </div>
    </div>
  )
}

// Illustrative picks for the animation only; the real list lives in the portal catalogue.
const PICKS = ['Llama 3.1 8B', 'Qwen 2.5 7B', 'Mistral 7B']

function PlaygroundVisual() {
  const still = useReducedMotion()
  const [pick, setPick] = useState(0)
  useEffect(() => {
    if (still) return
    const id = window.setInterval(() => setPick((p) => (p + 1) % PICKS.length), 2200)
    return () => window.clearInterval(id)
  }, [still])
  const order = [...PICKS.slice(pick), ...PICKS.slice(0, pick)]
  return (
    <div className="hw-vis hw-vis--score">
      <p className="hw-vis__cap">
        Trying <b>{PICKS[pick]}</b> in the playground
      </p>
      <LayoutGroup>
        <ol>
          {order.map((m, i) => (
            <motion.li layout key={m} className={i === 0 ? 'is-pick' : ''} transition={{ type: 'spring', stiffness: 400, damping: 34 }}>
              <span>{i + 1}</span>
              <b>{m}</b>
              <em>{i === 0 ? 'chatting' : 'saved'}</em>
            </motion.li>
          ))}
        </ol>
      </LayoutGroup>
    </div>
  )
}

function ApiVisual() {
  const nodes = ['Request', 'Model', 'Response', 'Billed']
  return (
    <div className="hw-vis hw-vis--learn">
      <div className="hw-loop">
        <i className="hw-loop__orbit" aria-hidden />
        {nodes.map((n, i) => (
          <span key={n} style={{ ['--a' as string]: `${i * 90}deg` }}>
            {i === 0 && <KeyRound size={13} aria-hidden />} {n}
          </span>
        ))}
      </div>
      <p className="hw-vis__cap">One API key, every model</p>
    </div>
  )
}

const STEP_VISUALS = [SignInVisual, WalletVisual, PlaygroundVisual, ApiVisual]

const EXAMPLE = `curl https://<inferxe-api>/api/v1/chat/completions \\
  -H "Authorization: Bearer $INFERXE_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "auto",
       "messages": [{"role": "user", "content": "Hello"}]}'`

export default function LlmPortal() {
  usePageMeta(
    'LLM Portal',
    'Call many LLMs through one OpenAI-compatible API: model catalogue, playground, API keys, request history and per-token billing from the same wallet as your GPUs.',
  )

  return (
    <div className="pf-page">
      <PfAmbient />
      <PfHero
        pill="LLM Portal"
        lines={['Many models.', 'One API key.', 'Pay per token.']}
        lead="Browse models from several providers, try them in the playground, then call them from your app with one OpenAI-compatible API. Usage is charged per token from your Inferxe wallet."
        actions={
          <>
            <LinkButton to="/llm/models" size="lg" arrow>
              Open the LLM portal
            </LinkButton>
            <LinkButton to="/developers" variant="glass" size="lg">
              Developer docs
            </LinkButton>
          </>
        }
        visual={
          <Glass className="pad-l" variant="deep">
            <span className="eyebrow eyebrow--plain">One request, any model</span>
            <pre style={{ margin: '12px 0 0', whiteSpace: 'pre-wrap', fontFamily: 'var(--font-mono)', fontSize: '0.8rem', color: 'var(--ink-2)' }}>
              {EXAMPLE}
            </pre>
          </Glass>
        }
      />

      <section className="section">
        <div className="container">
          <SectionHead
            eyebrow="What's inside"
            title={
              <>
                Everything you need <span className="grad-text">to use LLMs.</span>
              </>
            }
            lead="The LLM portal sits next to the GPU portal. Same account, same wallet."
          />
          <Stagger className="pf-tiles pf-tiles--3" stagger={0.08}>
            {FEATURES.map((f) => (
              <StaggerItem key={f.title} className="pf-tile">
                <Tilt>
                  <div className="pf-tile__screen">
                    <f.Screen />
                  </div>
                </Tilt>
                <span className="pf-tile__label">
                  <f.icon size={14} aria-hidden /> {f.title}
                </span>
                <p className="pf-tile__body">{f.body}</p>
              </StaggerItem>
            ))}
          </Stagger>
        </div>
      </section>

      <section className="section">
        <div className="container">
          <SectionHead
            eyebrow="Get started"
            title={
              <>
                From sign-in to first call <span className="grad-text">in four steps.</span>
              </>
            }
          />
          <StageStory stages={STEPS} visuals={STEP_VISUALS} />
          <Reveal>
            <LinkButton to="/gpus" variant="glass">
              Need a whole GPU instead? See the GPU catalogue
            </LinkButton>
          </Reveal>
        </div>
      </section>

      <CtaBand
        eyebrow="LLM Portal"
        title="Start calling models today."
        lead="Sign in with your Inferxe account, add credit, and get an API key that works with every model in the catalogue."
        primaryLabel="Open the LLM portal"
        primaryTo="/llm/models"
        secondaryLabel="See LLM pricing"
        secondaryTo="/llm-pricing"
      />
    </div>
  )
}
