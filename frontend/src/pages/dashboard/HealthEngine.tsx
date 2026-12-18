import { useSearchParams } from 'react-router-dom'
import { Bot, Cpu } from 'lucide-react'
import { DashboardLayout } from '../../components/dashboard/DashboardLayout'
import GpuHealthDashboard from './GpuHealthDashboard'
import LlmHealthDashboard from './LlmHealthDashboard'

type HealthTab = 'gpu' | 'llm'

/** One admin page hosting the GPU and LLM health engines as tabs (same tab pattern as Admin Console). */
export default function HealthEngine() {
  const [searchParams, setSearchParams] = useSearchParams()
  const activeTab: HealthTab = (searchParams.get('tab') || '').toLowerCase() === 'llm' ? 'llm' : 'gpu'

  const handleTabSwitch = (nextTab: HealthTab) => {
    const next = new URLSearchParams(searchParams)
    if (nextTab === 'gpu') next.delete('tab')
    else next.set('tab', 'llm')
    setSearchParams(next, { replace: true })
  }

  return (
    <DashboardLayout pageTitle="Health Engine" breadcrumb={[]} hideHeader={true}>
      <div className="dash-overview-grid">
        <header className="dash-console-header glass">
          <div className="dash-console-header-left">
            <div className="dash-console-title-row">
              <h1>Health Engine</h1>
            </div>
            <p>GPU fleet diagnostics and deployment readiness alongside LLM provider availability and latency health.</p>
          </div>
          <div className="dash-console-controls">
            <div className="dash-console-tabs" role="tablist" aria-label="Health Engine Views">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'gpu'}
                className={`dash-console-tab ${activeTab === 'gpu' ? 'is-active' : ''}`}
                onClick={() => handleTabSwitch('gpu')}
              >
                <Cpu size={15} />
                <span>GPU Health</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'llm'}
                className={`dash-console-tab ${activeTab === 'llm' ? 'is-active' : ''}`}
                onClick={() => handleTabSwitch('llm')}
              >
                <Bot size={15} />
                <span>LLM Health</span>
              </button>
            </div>
          </div>
        </header>

        {activeTab === 'gpu' ? <GpuHealthDashboard /> : <LlmHealthDashboard />}
      </div>
    </DashboardLayout>
  )
}
