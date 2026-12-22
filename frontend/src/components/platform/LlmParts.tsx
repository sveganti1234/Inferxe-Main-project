import { Link } from 'react-router-dom'
import { motion } from 'framer-motion'
import { ArrowRight, Check, Code2, Cpu, KeyRound, ListChecks, ReceiptText, Wallet } from 'lucide-react'
import { useTick } from './HeroTiles'
import { StageStory, type Stage } from './HowParts'
import { EASE } from './PfHero'

/* ── How an LLM call is handled: key check, wallet hold, model, per-token charge, log ── */
const LLM_FLOW: Stage[] = [
  { icon: KeyRound, title: 'Send a request with your key', body: 'Your app calls the OpenAI-compatible endpoint with an Inferxe API key. The key is checked against its stored hash; the secret itself is never kept.', status: 'live' },
  { icon: Wallet, title: 'Hold a little credit', body: 'Before the model runs, the most the request could cost is held in your wallet, so a call never runs past your balance.', status: 'live' },
  { icon: Cpu, title: 'Run on the model', body: 'The request goes to the provider hosting the model you picked, or the service picks one for "auto" and tells you which model ran.', status: 'live' },
  { icon: ReceiptText, title: 'Charge only what was used', body: 'When the answer is back, you pay for the tokens actually used. The rest of the hold goes straight back to your wallet.', status: 'live' },
  { icon: ListChecks, title: 'See it in your history', body: 'The request shows up in Orders & history with model, tokens, latency and cost, and the charge appears in your wallet transactions.', status: 'live' },
]

// Amounts and model names below are illustrative, to show the flow.
function Chips({ items }: { items: string[] }) {
  return (
    <div className="hw-vis hw-vis--describe">
      {items.map((c, i) => (
        <motion.span key={c} initial={{ opacity: 0, scale: 0.8, y: 8 }} animate={{ opacity: 1, scale: 1, y: 0 }} transition={{ delay: 0.1 * i, type: 'spring', stiffness: 380, damping: 22 }}>
          {c}
        </motion.span>
      ))}
    </div>
  )
}

const KeyVisual = () => <Chips items={['POST /api/v1/chat/completions', 'Bearer inf_live_••••', 'model: auto', 'key hash ✓']} />

function HoldVisual() {
  return (
    <div className="hw-vis hw-vis--adapter">
      <span className="hw-node hw-node--core">
        <Wallet size={14} aria-hidden /> Wallet ₹500.00
      </span>
      <motion.span className="hw-wire" initial={{ scaleY: 0 }} animate={{ scaleY: 1 }} transition={{ duration: 0.5, ease: EASE }} />
      <motion.span className="hw-node hw-node--next" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.35 }}>
        Hold ₹0.02
        <small>released or charged after the call</small>
      </motion.span>
    </div>
  )
}

const MODELS = ['Llama 3.1 8B', 'Qwen 2.5 7B', 'Mistral 7B']
function ModelVisual() {
  const on = useTick(1600) % MODELS.length
  return (
    <div className="hw-vis hw-vis--score">
      <p className="hw-vis__cap">
        Running on <b>{MODELS[on]}</b>
      </p>
      <ol>
        {MODELS.map((m, i) => (
          <li key={m} className={i === on ? 'is-pick' : ''}>
            <span>{i + 1}</span>
            <b>{m}</b>
            <em>{i === on ? 'answering' : 'ready'}</em>
          </li>
        ))}
      </ol>
    </div>
  )
}

const SettleVisual = () => <Chips items={['Held ₹0.02', '412 tokens used', 'Charged ₹0.01', '₹0.01 returned']} />
const LogVisual = () => <Chips items={['Orders & history', 'llama-3.1-8b · 412 tok', '820 ms · success', 'Wallet −₹0.01']} />

export function LlmFlowStory() {
  return <StageStory stages={LLM_FLOW} visuals={[KeyVisual, HoldVisual, ModelVisual, SettleVisual, LogVisual]} />
}

/* ── Rent a GPU or call an LLM: same account, same wallet ── */
const CHOICE = [
  { q: 'What you get', gpu: 'A whole GPU for your own model, weights and runtime.', llm: 'Ready-hosted models behind one API. No GPU to manage.' },
  { q: 'How you pay', gpu: 'By the hour while the GPU runs.', llm: 'Per token, only for what each request uses.' },
  { q: 'Best for', gpu: 'Fine-tuning, custom models, steady heavy traffic.', llm: 'Chat, apps and prototypes, spiky or low traffic.' },
  { q: 'Where to start', gpu: 'GPU catalogue and fit check.', llm: 'LLM Portal: catalogue, playground and API keys.' },
]

export function GpuOrLlm() {
  return (
    <>
      <div className="pf-compare" role="table" aria-label="Rent a GPU or call an LLM">
        <div className="pf-compare__row pf-compare__head" role="row">
          <span role="columnheader">The question</span>
          <span role="columnheader">
            <Cpu size={14} aria-hidden /> Rent a GPU
          </span>
          <span role="columnheader">
            <Code2 size={14} aria-hidden /> Call an LLM
          </span>
        </div>
        {CHOICE.map((c, i) => (
          <motion.div
            className="pf-compare__row"
            role="row"
            key={c.q}
            initial={{ opacity: 0, x: -28 }}
            whileInView={{ opacity: 1, x: 0 }}
            viewport={{ once: true, amount: 0.6 }}
            transition={{ duration: 0.55, delay: i * 0.08, ease: EASE }}
          >
            <b role="cell">{c.q}</b>
            <span role="cell" className="pf-compare__after">
              <Check size={15} aria-hidden /> {c.gpu}
            </span>
            <span role="cell" className="pf-compare__after">
              <Check size={15} aria-hidden /> {c.llm}
            </span>
          </motion.div>
        ))}
      </div>
      <p className="mt-3">
        <Link to="/llm-portal" className="pf-link">
          Explore the LLM Portal <ArrowRight size={15} aria-hidden />
        </Link>
      </p>
    </>
  )
}

/* ── Tile screen: a new API key types out, then hides behind its hash ── */
const SECRET = 'inf_live_7f3a9c2e51b8d4'
export function KeyTile() {
  const t = useTick(110) % (SECRET.length + 25)
  const shown = t <= SECRET.length ? SECRET.slice(0, t) : SECRET.slice(0, 9) + '••••••••••'
  return (
    <div className="pf-tile__api">
      <p className="pf-tile__mono">
        <b>new key</b> · {t <= SECRET.length ? 'copy it now' : 'stored as a hash'}
      </p>
      <p className="pf-tile__big" style={{ fontFamily: 'var(--font-mono)', fontSize: '1.05rem', wordBreak: 'break-all' }}>
        {shown}
        {t <= SECRET.length && <i className="pf-caret" />}
      </p>
    </div>
  )
}
