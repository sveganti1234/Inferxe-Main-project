import { CtaBand } from '../components/CtaBand'
import { Lifecycle, StageStory, TraceCard } from '../components/platform/HowParts'
import { LlmFlowStory } from '../components/platform/LlmParts'
import { PfAmbient, PfHero } from '../components/platform/PfHero'
import { LinkButton } from '../components/ui/Button'
import { Reveal } from '../components/ui/Reveal'
import { SectionHead } from '../components/ui/SectionHead'
import { Simulator } from '../components/widgets/Simulator'
import { usePageMeta } from '../lib/hooks'
import '../styles/platform.css'
import '../styles/product.css'

export default function HowItWorks() {
  usePageMeta(
    'How it works',
    'How Inferxe picks a GPU: describe the workload, filter out GPUs that cannot hold it, then rank the rest by cost or speed. Provisioning through provider adapters is coming next.',
  )
  return (
    <div className="pf-page">
      <PfAmbient />
      <PfHero
        pill="How it works"
        lines={['From your model', 'to a GPU or an LLM,', 'step by step.']}
        lead="You describe the model and what matters to you. Inferxe works out the memory it needs, drops every GPU that cannot hold it or breaks your rules, and ranks what is left. Calling an LLM instead? Each request is checked, charged per token and logged. The first three GPU steps work today. Provisioning through provider adapters comes next."
        actions={
          <>
            <LinkButton href="#simulator" size="lg" arrow>
              Run the simulator
            </LinkButton>
            <LinkButton to="/platform" variant="glass" size="lg">
              Platform overview
            </LinkButton>
          </>
        }
        visual={<TraceCard />}
      />

      <section className="section">
        <div className="container">
          <SectionHead
            eyebrow="Five steps"
            title={
              <>
                Describe. Filter. Score. <span className="grad-text">Provision. Learn.</span>
              </>
            }
            lead="Each step has one job and hands a clear result to the next. Scroll through them; each one shows whether it runs today or is still to come."
          />
          <StageStory />
        </div>
      </section>

      <section className="section">
        <div className="container">
          <SectionHead
            eyebrow="LLM calls"
            title={
              <>
                From API call to <span className="grad-text">per-token charge.</span>
              </>
            }
            lead="Calling a hosted model through the LLM Portal skips GPU placement. Here is what happens to each request, from your key to your wallet."
          />
          <LlmFlowStory />
          <Reveal>
            <LinkButton to="/llm-portal" variant="glass">
              Explore the LLM Portal
            </LinkButton>
          </Reveal>
        </div>
      </section>

      <section className="section" id="simulator">
        <div className="container">
          <SectionHead
            eyebrow="Try it"
            title={
              <>
                Watch a placement <span className="grad-text">decision trace</span>.
              </>
            }
            lead="Pick a workload and run it through the steps. Try “Too large” to see a request that cannot fit get turned down cleanly. Steps after the decision show the planned flow; no GPU is provisioned."
          />
          <Reveal>
            <Simulator />
          </Reveal>
        </div>
      </section>

      <section className="section">
        <div className="container">
          <SectionHead
            eyebrow="Deployment lifecycle · coming with GPU deployments"
            title={
              <>
                Explicit states. <span className="grad-text">No orphaned GPUs.</span>
              </>
            }
            lead="When deployments go live, each one will always be in a known state, so a retry never provisions twice and a failure never leaves a GPU running unseen."
          />
          <Reveal>
            <Lifecycle />
          </Reveal>
          <p className="dim hw-life__cap">Simplified state machine, for illustration.</p>
        </div>
      </section>

      <CtaBand
        title="See which GPU fits your model."
        lead="Describe your model and what matters to you. Inferxe checks the fit and ranks the GPUs that can run it, with the reasons shown."
      />
    </div>
  )
}
