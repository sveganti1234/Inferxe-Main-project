import { motion } from 'framer-motion'
import { Clock3, FlaskConical, Layers, ShieldCheck, Waypoints } from 'lucide-react'
import { CtaBand } from '../components/CtaBand'
import { Catalogue, FitMatrix, SpecRace, VramTowers } from '../components/platform/GpuParts'
import { PfAmbient, PfHero } from '../components/platform/PfHero'
import { Tilt } from '../components/platform/Tilt'
import { LinkButton } from '../components/ui/Button'
import { Glass } from '../components/ui/Glass'
import { Reveal, Stagger, StaggerItem } from '../components/ui/Reveal'
import { SectionHead } from '../components/ui/SectionHead'
import { CurrencySelector } from '../components/widgets/CurrencySelector'
import { GpuStudio } from '../components/widgets/GpuStudio'
import { GpuOrLlm } from '../components/platform/LlmParts'
import { BENCH_METRICS } from '../data/content'
import { GPUS } from '../data/gpus'
import { usePageMeta } from '../lib/hooks'
import '../styles/platform.css'
import '../styles/product.css'

const PILLARS = [
  { icon: FlaskConical, title: 'Benchmark corpus', body: 'Measure TTFT, latency and tokens/sec across L4, L40S, H100 and H200, on real workloads, not datasheets.' },
  { icon: Waypoints, title: 'Routing validation', body: 'Test compatibility and scoring on real workloads, including VRAM edge cases where a model barely fits.' },
  { icon: Layers, title: 'vLLM serving', body: 'Validate vLLM serving for Qwen, Llama and Mistral models on each GPU class.' },
]

export default function Gpus() {
  usePageMeta(
    'GPU catalogue',
    'NVIDIA GPUs from L4 to GB200: memory, bandwidth and planning rates side by side, a model-to-GPU fit matrix, a placement console and the benchmark programme behind routing.',
  )

  return (
    <div className="pf-page">
      <PfAmbient />
      <PfHero
        pill="GPU catalogue"
        lines={['Every GPU class.', 'Know what fits', 'before you rent.']}
        lead="Memory, bandwidth and planning rates for each NVIDIA GPU class, side by side. Pick a model and see which cards can hold it. Rates are planning figures, not live quotes."
        actions={
          <>
            <LinkButton href="#studio" size="lg" arrow>
              Open the placement console
            </LinkButton>
            <LinkButton to="/pricing" variant="glass" size="lg">
              GPU pricing
            </LinkButton>
          </>
        }
        visual={<VramTowers />}
      />

      <section className="section">
        <div className="container">
          <div className="row row--between row--wrap" style={{ gap: 16, marginBottom: 18 }}>
            <SectionHead
              eyebrow="Catalogue"
              title={
                <>
                  Six GPU classes, <span className="grad-text">one role each.</span>
                </>
              }
              lead="What each class is best used for, and where it sits in the Inferxe plan. Search by name, architecture or use."
            />
            <CurrencySelector compact label="Catalogue currency" />
          </div>
          <Catalogue />
        </div>
      </section>

      <section className="section">
        <div className="container">
          <SectionHead
            eyebrow="Compare"
            title={
              <>
                Memory decides what fits. <span className="grad-text">Bandwidth decides how fast.</span>
              </>
            }
            lead="Switch the metric and watch the order change. The card with the most memory is not always the right one."
          />
          <Reveal>
            <SpecRace />
          </Reveal>
        </div>
      </section>

      <section className="section">
        <div className="container">
          <SectionHead
            eyebrow="Fit matrix"
            title={
              <>
                Every model against <span className="grad-text">every card.</span>
              </>
            }
            lead="Change precision, context and traffic. Each cell shows how much of the GPU’s usable memory the model would take, using the same formula as the platform."
          />
          <Reveal>
            <FitMatrix />
          </Reveal>
        </div>
      </section>

      <section className="section" id="studio-sec">
        <div className="container">
          <SectionHead
            eyebrow="Placement console"
            title={
              <>
                Dial in a workload, <span className="grad-text">see the decision.</span>
              </>
            }
            lead="Budget, speed target and priority on top of the fit check, with the reasoning shown."
          />
          <Reveal>
            <GpuStudio />
          </Reveal>
        </div>
      </section>

      {/* Benchmarks */}
      <section className="section bench">
        <div className="container">
          <SectionHead
            eyebrow="Benchmark programme"
            title={
              <>
                Measured, <span className="grad-text">not assumed.</span>
              </>
            }
            lead="Routing is only as good as its data. Inferxe is building a benchmark corpus on NVIDIA hardware so placement is checked against measurement. Results are published once verified; until then the table stays empty."
          />
          <Stagger className="gc-pillars" stagger={0.08}>
            {PILLARS.map((p) => (
              <StaggerItem key={p.title}>
                <Tilt>
                  <div className="gc-pillar">
                    <span className="pf-ess__icon">
                      <p.icon size={18} aria-hidden />
                    </span>
                    <h3 className="h3">{p.title}</h3>
                    <p>{p.body}</p>
                  </div>
                </Tilt>
              </StaggerItem>
            ))}
          </Stagger>

          <Reveal>
            <Glass className="pad-l bench__table" variant="deep">
              <div className="row row--between row--wrap">
                <span className="eyebrow eyebrow--plain">Benchmark results</span>
                <span className="chip chip--amber">
                  <Clock3 aria-hidden /> In progress · nothing is claimed until verified
                </span>
              </div>
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>GPU</th>
                      <th>TTFT</th>
                      <th>E2E latency</th>
                      <th>Tokens / sec</th>
                      <th>Max concurrency</th>
                    </tr>
                  </thead>
                  <tbody>
                    {GPUS.slice(0, 4).map((g) => (
                      <tr key={g.id}>
                        <td>{g.name}</td>
                        {[0, 1, 2, 3].map((k) => (
                          <td key={k}>
                            <span className="pending gc-pending">pending</span>
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Glass>
          </Reveal>

          <Reveal delay={0.05}>
            <div className="metrics">
              <span className="engrave">What we measure</span>
              <div className="row row--wrap" style={{ gap: 10 }}>
                {BENCH_METRICS.map((m, i) => (
                  <motion.span
                    className="chip"
                    key={m}
                    initial={{ opacity: 0, scale: 0.85 }}
                    whileInView={{ opacity: 1, scale: 1 }}
                    viewport={{ once: true }}
                    transition={{ delay: i * 0.04, type: 'spring', stiffness: 400, damping: 24 }}
                  >
                    <ShieldCheck aria-hidden /> {m}
                  </motion.span>
                ))}
              </div>
            </div>
          </Reveal>
        </div>
      </section>

      <section className="section">
        <div className="container">
          <SectionHead
            eyebrow="No GPU needed?"
            title={
              <>
                Many models are <span className="grad-text">one API call away.</span>
              </>
            }
            lead="If you only want answers from a model, the LLM Portal runs it for you and charges per token from the same wallet."
          />
          <Reveal>
            <GpuOrLlm />
          </Reveal>
        </div>
      </section>

      <CtaBand
        title="Know your GPU before you rent it."
        lead="Describe your model and what matters to you. Inferxe checks the fit, ranks the GPUs that can run it and shows the cost before you commit."
      />
    </div>
  )
}
