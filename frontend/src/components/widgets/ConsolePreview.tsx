import {
  Activity,
  BrainCircuit,
  Cpu,
  HardDrive,
  KeyRound,
  LayoutDashboard,
  Rocket,
  Wallet,
} from 'lucide-react'
import { useState } from 'react'

export type ConsolePreviewTab = 'overview' | 'gpus' | 'deployments' | 'billing'
type TabId = ConsolePreviewTab

const SIDEBAR_GROUPS: { group: string; items: { id: TabId | string; label: string; icon: typeof LayoutDashboard; clickable?: boolean }[] }[] = [
  {
    group: 'General',
    items: [{ id: 'overview', label: 'Overview', icon: LayoutDashboard, clickable: true }],
  },
  {
    group: 'Compute & AI',
    items: [
      { id: 'gpus', label: 'GPU Marketplace', icon: Cpu, clickable: true },
      { id: 'deployments', label: 'Deployments', icon: Rocket, clickable: true },
      { id: 'models', label: 'LLM Catalog', icon: BrainCircuit },
      { id: 'storage', label: 'Storage', icon: HardDrive },
    ],
  },
  {
    group: 'Orders & Billing',
    items: [
      { id: 'billing', label: 'Billing & Wallet', icon: Wallet, clickable: true },
      { id: 'api-keys', label: 'API Keys', icon: KeyRound },
    ],
  },
]

const STATS = [
  { label: 'Wallet balance', value: '₹18,450', sub: 'Normal · INR' },
  { label: 'Active GPUs', value: '3', sub: '2 running · 1 starting' },
  { label: 'Month spend', value: '₹4,280', sub: 'Verified debits' },
  { label: 'Est. burn', value: '₹260/hr', sub: '~71 hrs runway' },
]

const DEPLOYMENTS = [
  { name: 'qwen-chat-prod', model: 'Qwen2.5 7B', gpu: 'L4 · 24 GB', state: 'Running', tone: 'ok', rate: '₹60/hr' },
  { name: 'llama-8b-api', model: 'Llama 3.1 8B', gpu: 'L40S · 48 GB', state: 'Running', tone: 'ok', rate: '₹100/hr' },
  { name: 'mistral-eval', model: 'Mistral 7B', gpu: 'L40S · 48 GB', state: 'Provisioning', tone: 'warn', rate: '₹100/hr' },
]

const MARKET_GPUS = [
  { name: 'NVIDIA L4', vram: '24 GB', region: 'IN · Mumbai', rate: '₹60/hr', avail: 'Available' },
  { name: 'NVIDIA L40S', vram: '48 GB', region: 'IN · Mumbai', rate: '₹100/hr', avail: 'Available' },
  { name: 'NVIDIA H100', vram: '80 GB', region: 'IN · Navi Mumbai', rate: '₹275/hr', avail: 'Limited' },
]

const LEDGER = [
  { desc: 'Wallet top-up · UPI', date: 'Today, 09:14', amount: '+₹10,000', pos: true },
  { desc: 'llama-8b-api · L40S (6h)', date: 'Yesterday', amount: '-₹600', pos: false },
  { desc: 'qwen-chat-prod · L4 (12h)', date: '2 days ago', amount: '-₹720', pos: false },
]

export function ConsolePreview({
  tab: controlledTab,
  onTabChange,
}: {
  tab?: TabId
  onTabChange?: (tab: TabId) => void
} = {}) {
  const [internalTab, setInternalTab] = useState<TabId>('overview')
  const tab = controlledTab ?? internalTab
  const setTab = (next: TabId) => {
    onTabChange?.(next)
    if (controlledTab === undefined) setInternalTab(next)
  }

  return (
    <div className="console cx-prev glass glass--deep">
      <div className="console__bar">
        <span className="code__dots" aria-hidden>
          <i />
          <i />
          <i />
        </span>
        <span className="console__url">app.inferxe.ai / dashboard / app</span>
        <span className="chip chip--lime chip--sm">Customer Console</span>
      </div>

      <div className="cx-prev__shell">
        <aside className="cx-prev__side" aria-label="Console preview navigation">
          <div className="cx-prev__brand">
            <span className="cx-prev__dot" aria-hidden />
            <strong>Inferxe</strong>
            <small>Workspace</small>
          </div>
          {SIDEBAR_GROUPS.map((g) => (
            <div key={g.group} className="cx-prev__group">
              <span className="cx-prev__glabel">{g.group}</span>
              {g.items.map((item) => {
                const Icon = item.icon
                const isOn = tab === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`cx-prev__nav ${isOn ? 'is-on' : ''}`}
                    onClick={() => {
                      if (item.clickable) setTab(item.id as TabId)
                    }}
                    disabled={!item.clickable}
                  >
                    <Icon size={13} aria-hidden />
                    <span>{item.label}</span>
                  </button>
                )
              })}
            </div>
          ))}
        </aside>

        <div className="cx-prev__main">
          <div className="cx-prev__head">
            <div>
              <span className="cx-prev__crumb">
                {tab === 'overview' && 'General / Overview'}
                {tab === 'gpus' && 'Compute & AI / GPU Marketplace'}
                {tab === 'deployments' && 'Compute & AI / Deployments'}
                {tab === 'billing' && 'Orders & Billing / Billing & Wallet'}
              </span>
              <strong>
                {tab === 'overview' && 'Welcome back'}
                {tab === 'gpus' && 'GPU Marketplace'}
                {tab === 'deployments' && 'Active Deployments'}
                {tab === 'billing' && 'Billing & Wallet'}
              </strong>
            </div>
            <span className="cx-prev__cta">+ Deploy GPU</span>
          </div>

          {tab === 'overview' && (
            <>
              <div className="cx-prev__stats">
                {STATS.map((s) => (
                  <div key={s.label} className="cx-prev__stat">
                    <span>{s.label}</span>
                    <b>{s.value}</b>
                    <small>{s.sub}</small>
                  </div>
                ))}
              </div>

              <div className="cx-prev__card">
                <div className="cx-prev__card-head">
                  <span>Active deployments</span>
                  <small>
                    <Activity size={12} aria-hidden /> Live telemetry
                  </small>
                </div>
                <div className="cx-prev__rows">
                  {DEPLOYMENTS.map((r) => (
                    <div key={r.name} className="cx-prev__row">
                      <div>
                        <b>{r.name}</b>
                        <small>{r.model}</small>
                      </div>
                      <span className="cx-prev__tag">{r.gpu}</span>
                      <span className={`cx-prev__pill is-${r.tone}`}>{r.state}</span>
                      <span className="cx-prev__rate">{r.rate}</span>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}

          {tab === 'gpus' && (
            <div className="cx-prev__card">
              <div className="cx-prev__card-head">
                <span>Listed NVIDIA capacity</span>
                <small>India-first regions</small>
              </div>
              <div className="cx-prev__rows">
                {MARKET_GPUS.map((g) => (
                  <div key={g.name} className="cx-prev__row">
                    <div>
                      <b>{g.name}</b>
                      <small>{g.region}</small>
                    </div>
                    <span className="cx-prev__tag">{g.vram}</span>
                    <span className="cx-prev__pill is-ok">{g.avail}</span>
                    <span className="cx-prev__rate">{g.rate}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'deployments' && (
            <div className="cx-prev__card">
              <div className="cx-prev__card-head">
                <span>Running &amp; provisioning workloads</span>
                <small>3 total</small>
              </div>
              <div className="cx-prev__rows">
                {DEPLOYMENTS.map((r) => (
                  <div key={r.name} className="cx-prev__row">
                    <div>
                      <b>{r.name}</b>
                      <small>{r.model}</small>
                    </div>
                    <span className="cx-prev__tag">{r.gpu}</span>
                    <span className={`cx-prev__pill is-${r.tone}`}>{r.state}</span>
                    <span className="cx-prev__rate">{r.rate}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'billing' && (
            <div className="cx-prev__card">
              <div className="cx-prev__card-head">
                <span>Recent wallet ledger</span>
                <small>Balance: ₹18,450</small>
              </div>
              <div className="cx-prev__rows">
                {LEDGER.map((l) => (
                  <div key={l.desc} className="cx-prev__row cx-prev__row--ledger">
                    <div>
                      <b>{l.desc}</b>
                      <small>{l.date}</small>
                    </div>
                    <span className={`cx-prev__rate ${l.pos ? 'is-pos' : ''}`}>{l.amount}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
