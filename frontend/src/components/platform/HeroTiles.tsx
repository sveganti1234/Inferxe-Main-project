import { useEffect, useState, type ComponentType } from 'react'
import { motion, useReducedMotion } from 'framer-motion'
import { Code2, Cpu, MemoryStick, NotebookPen, type LucideIcon } from 'lucide-react'
import { GPUS, MODELS } from '../../data/gpus'
import { estimateMemory } from '../../lib/calc'
import { Tilt } from './Tilt'

/** Counter that ticks every `ms`; frozen at 0 when the visitor prefers reduced motion. */
export function useTick(ms: number) {
  const still = useReducedMotion()
  const [n, setN] = useState(0)
  useEffect(() => {
    if (still) return
    const id = window.setInterval(() => setN((x) => x + 1), ms)
    return () => window.clearInterval(id)
  }, [ms, still])
  return n
}

const FIT_MODELS = ['qwen2.5-7b', 'llama-3.1-8b', 'qwen2.5-14b', 'mistral-small-24b'].map((id) => MODELS.find((m) => m.id === id)!)
const MAX_GB = 80

function FitTile() {
  const m = FIT_MODELS[useTick(2600) % FIT_MODELS.length]
  const need = estimateMemory({ modelId: m.id, quant: 'fp16', context: 8192, concurrency: 4 }).need
  return (
    <div className="pf-tile__fit">
      <p className="pf-tile__mono">{m.name.replace(' Instruct', '')} · FP16 · 8K × 4</p>
      <div className="pf-tile__gauge">
        <motion.i animate={{ width: `${(need / MAX_GB) * 100}%` }} transition={{ duration: 0.8, ease: [0.22, 1, 0.36, 1] }} />
        {[24, 48].map((gb) => (
          <span key={gb} className="pf-tile__tick" style={{ left: `${(gb / MAX_GB) * 100}%` }}>
            {gb}
          </span>
        ))}
      </div>
      <p className="pf-tile__big">
        {need.toFixed(1)} <small>GB needed</small>
      </p>
    </div>
  )
}

const RANK = GPUS.filter((g) => g.rate != null && g.bandwidth != null)

function RankTile() {
  const speed = useTick(3000) % 2 === 1
  const rows = [...RANK].sort((a, b) => (speed ? b.bandwidth! - a.bandwidth! : a.rate! - b.rate!))
  return (
    <div className="pf-tile__rank">
      <p className="pf-tile__mono">
        priority: <b>{speed ? 'speed' : 'cost'}</b>
      </p>
      <ul>
        {rows.map((g, i) => (
          <motion.li layout key={g.id} transition={{ type: 'spring', stiffness: 380, damping: 32 }} className={i === 0 ? 'is-top' : ''}>
            <span>{g.name}</span>
            <span>{speed ? g.bandwidthLabel.replace('up to ', '') : `₹${g.rate}/hr`}</span>
          </motion.li>
        ))}
      </ul>
    </div>
  )
}

const NB_LINES = ['import torch', 'torch.cuda.is_available()']
function NotebookTile() {
  const tick = useTick(90)
  const total = NB_LINES.join('').length
  const shown = tick % (total + 30) // type, then hold before looping
  let start = 0
  return (
    <div className="pf-tile__nb">
      {NB_LINES.map((line, i) => {
        const from = start
        start += line.length
        const typing = shown >= from && shown < from + line.length
        return (
          <p key={i}>
            <span className="pf-c-dim">[{i + 1}]</span> {line.slice(0, Math.max(0, shown - from))}
            {typing && <i className="pf-caret" />}
          </p>
        )
      })}
      <p className={`pf-c-str pf-tile__out${shown >= total ? ' is-on' : ''}`}>True</p>
    </div>
  )
}

const ANSWER = 'Tensor parallelism splits each layer across several GPUs so one large model can be served from all of them at once.'.split(' ')
function ApiTile() {
  const n = useTick(140) % (ANSWER.length + 18)
  return (
    <div className="pf-tile__api">
      <p className="pf-tile__mono">
        <b>POST</b> /api/v1/inference
      </p>
      <p className="pf-tile__reply">
        {ANSWER.slice(0, n).join(' ')}
        <i className="pf-caret" />
      </p>
    </div>
  )
}

const TILES: { id: string; href: string; icon: LucideIcon; title: string; Body: ComponentType }[] = [
  { id: 'fit', href: '#try', icon: MemoryStick, title: 'Fit check', Body: FitTile },
  { id: 'rank', href: '#try', icon: Cpu, title: 'Placement ranking', Body: RankTile },
  { id: 'nb', href: '#products', icon: NotebookPen, title: 'Notebooks · preview', Body: NotebookTile },
  { id: 'api', href: '#products', icon: Code2, title: 'Model API', Body: ApiTile },
]

export function HeroTiles() {
  return (
    <div className="pf-tiles">
      {TILES.map((t, i) => (
        <motion.a
          key={t.id}
          href={t.href}
          className="pf-tile"
          initial={{ opacity: 0, y: 24 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.7, delay: 0.35 + i * 0.1, ease: [0.22, 1, 0.36, 1] }}
        >
          <Tilt>
            <div className="pf-tile__screen">
              <t.Body />
            </div>
          </Tilt>
          <span className="pf-tile__label">
            <t.icon size={14} aria-hidden /> {t.title}
          </span>
        </motion.a>
      ))}
    </div>
  )
}
