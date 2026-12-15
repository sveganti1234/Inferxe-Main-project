import { PresenceContext } from 'framer-motion'
import { CircleAlert } from 'lucide-react'
import { BlurText } from '../components/reactbits/BlurText'
import { Magnet } from '../components/reactbits/Magnet'
import { AccessMap } from '../components/security/AccessMap'
import { CsfWheel } from '../components/security/CsfWheel'
import { DataFlow } from '../components/security/DataFlow'
import { LayerSpine } from '../components/security/LayerSpine'
import { RequestJourney } from '../components/security/RequestJourney'
import { SecurityHero } from '../components/security/SecurityHero'
import { StatusPill } from '../components/security/StatusPill'
import { LinkButton } from '../components/ui/Button'
import { Reveal, Stagger, StaggerItem } from '../components/ui/Reveal'
import { SectionHead } from '../components/ui/SectionHead'
import { RiskMatrix } from '../components/widgets/RiskMatrix'
import { ACCESS_CONTROLS, PRIVACY_CARDS, PRIVACY_PENDING } from '../data/content'
import { usePageMeta } from '../lib/hooks'

export default function Security() {
  usePageMeta(
    'Security & trust',
    'How Inferxe protects credentials, prompts and data: verified sign-in, role-based access, isolated endpoints, rate limits, input validation and an audit trail, with what is still on the roadmap.',
  )
  return (
    // App mounts routes under <AnimatePresence initial={false}>, which skips every entry and scroll reveal on a direct page
    // load; a null presence context lets this page's reveals play however it was reached
    <PresenceContext.Provider value={null}>
      {/* 1. Hero */}
      <SecurityHero />

      {/* 2. Control */}
      <section className="section sec-sec" id="control">
        <div className="container sec-control">
          <div className="sec-control__copy">
            <SectionHead
              eyebrow="Control"
              title={
                <>
                  Who can do <span className="grad-text">what</span>, and how we check.
                </>
              }
              lead="Access is decided on the server from verified identity. Nothing in a token or a browser can grant more."
            />
            <Reveal delay={0.1}>
              <div className="sec-control__rbac">
                <span>Role-based access</span>
                <StatusPill status="live" />
              </div>
            </Reveal>
            <Stagger className="sec-ledger" stagger={0.09}>
              {ACCESS_CONTROLS.map((c) => (
                <StaggerItem key={c.title} className="sec-ledger__row">
                  <div className="sec-ledger__head">
                    <h3 className="h3">{c.title}</h3>
                    <StatusPill status={c.status} />
                  </div>
                  <p>{c.body}</p>
                  {c.tags && (
                    <div className="sec-ledger__tags">
                      {c.tags.map((t) => (
                        <code key={t}>{t}</code>
                      ))}
                    </div>
                  )}
                </StaggerItem>
              ))}
            </Stagger>
          </div>
          <Reveal x={30} y={0} className="sec-control__visual">
            <AccessMap />
          </Reveal>
        </div>
      </section>

      {/* 3. Six layers of protection */}
      <section className="section sec-sec sec-layers" id="layers">
        <div className="container">
          <SectionHead
            center
            eyebrow="Controls"
            title={
              <>
                Six layers of <span className="grad-text">protection</span>.
              </>
            }
            lead="From secrets to audit trails, each layer keeps credentials, prompts and GPU spend safe. Each one says where it stands today."
          />
          <Reveal>
            <ul className="sec-legend" aria-label="What the status labels mean">
              <li>
                <StatusPill status="live" /> running in the platform
              </li>
              <li>
                <StatusPill status="partial" /> covers part of what it describes
              </li>
              <li>
                <StatusPill status="rollout" /> built; switched on by a pending database update
              </li>
            </ul>
          </Reveal>
          <LayerSpine />
        </div>
      </section>

      {/* 4. Privacy & data */}
      <section className="section sec-sec privacy" id="privacy">
        <img className="privacy__bg" src="/images/matrix.webp" alt="" loading="lazy" />
        <div className="privacy__shade" aria-hidden />
        <div className="container">
          <SectionHead
            eyebrow="Privacy & data"
            title={
              <>
                Store the <span className="grad-text">minimum</span>. Protect all of it.
              </>
            }
            lead="Where a request’s data goes, who can reach it, and what is still being defined."
          />
          <Reveal>
            <DataFlow />
          </Reveal>
          <div className="sec-privacy">
            <Stagger className="sec-facts" stagger={0.08}>
              {PRIVACY_CARDS.map((p) => (
                <StaggerItem key={p.title} className="sec-facts__item">
                  <span className="sec-facts__icon">
                    <p.icon aria-hidden />
                  </span>
                  <div>
                    <div className="sec-facts__title">
                      <h3 className="h3">{p.title}</h3>
                      <StatusPill status={p.status} />
                    </div>
                    <p>{p.body}</p>
                  </div>
                </StaggerItem>
              ))}
            </Stagger>
            <Reveal x={24} y={0}>
              <aside className="sec-pending">
                <span className="sec-pending__icon">
                  <CircleAlert aria-hidden />
                </span>
                <h3 className="h3">Still being defined</h3>
                <ul className="sec-pending__list">
                  {PRIVACY_PENDING.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
                <p className="muted">
                  Inferxe is in MVP build. We would rather tell you what is designed and what is verified than imply assurance we have not
                  yet earned.
                </p>
              </aside>
            </Reveal>
          </div>
        </div>
      </section>

      {/* 5. Risk framework */}
      <section className="section sec-sec" id="risk">
        <div className="container">
          <SectionHead
            eyebrow="Risk framework"
            title={
              <>
                Risk managed across <span className="grad-text">six functions</span>.
              </>
            }
            lead="We organise our controls with the six functions of the NIST Cybersecurity Framework 2.0. It is a reference we work against, not a certification. Select a function to see what sits under it."
          />
          <CsfWheel />
          <p className="sec-note">NIST CSF 2.0 is referenced for structure only. Inferxe holds no certification or formal attestation.</p>
          <div className="sec-risk">
            <SectionHead
              title={
                <>
                  Fifteen risks, <span className="grad-text">scored and owned</span>.
                </>
              }
              lead="Every identified risk has a likelihood, an impact, a mitigation and an owner. Select a cell to see what sits there."
            />
            <Reveal>
              <RiskMatrix />
            </Reveal>
          </div>
        </div>
      </section>

      {/* 6. How Inferxe protects data */}
      <section className="section sec-sec sec-how" id="how">
        <div className="sec-how__glow" aria-hidden />
        <div className="container">
          <SectionHead
            center
            eyebrow="How Inferxe protects data"
            title={
              <>
                What happens to a <span className="grad-text">request</span>.
              </>
            }
            lead="Five stages, in the order a request meets them."
          />
          <RequestJourney />
        </div>
      </section>

      {/* 7. Request access */}
      <section className="section sec-close" id="request-access">
        <div className="sec-close__glow" aria-hidden />
        <div className="container sec-close__inner">
          <Reveal>
            <span className="eyebrow">Request access</span>
          </Reveal>
          <h2 className="h1 sec-close__title">
            <span className="sr-only">Security starts with the right questions.</span>
            <BlurText className="sec-line" text="Security starts with" />
            <BlurText className="sec-line" wordClassName="grad-text" text="the right questions." startDelay={0.35} />
          </h2>
          <Reveal delay={0.35}>
            <p className="lead">
              Have questions about how Inferxe handles access, inference requests or customer data? Talk to our team about your security
              requirements.
            </p>
          </Reveal>
          <Reveal delay={0.5}>
            <Magnet className="sec-hero__magnet">
              <LinkButton to="/contact" size="lg" arrow className="sec-hero__cta">
                Request Access
              </LinkButton>
            </Magnet>
          </Reveal>
        </div>
      </section>
    </PresenceContext.Provider>
  )
}
