import {
  Activity,
  ArrowRight,
  BookOpen,
  Briefcase,
  Cpu,
  Gauge,
  Globe2,
  Layers,
  ListChecks,
  Mail,
  Plug,
  ServerCog,
  type LucideIcon,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, Navigate, useLocation, useParams } from 'react-router-dom'
import { COMPANY_SECTIONS, CompanyLayout, type CompanySectionId } from '../components/CompanyLayout'
import { ContactSection } from '../components/ContactSection'
import { LogoMark } from '../components/Logo'
import { PageHero } from '../components/PageHero'
import { Button, LinkButton } from '../components/ui/Button'
import { Glass, Plate } from '../components/ui/Glass'
import { Reveal, Stagger, StaggerItem } from '../components/ui/Reveal'
import { SectionHead } from '../components/ui/SectionHead'
import { SITE } from '../data/site'
import { usePageMeta } from '../lib/hooks'

const LEGACY_SECTION_HASH: Record<string, CompanySectionId> = {
  overview: 'overview',
  about: 'about-inferxe',
  'about-inferxe': 'about-inferxe',
  'how-it-works': 'how-it-works',
  'customer-stories': 'customer-stories',
  support: 'support',
  updates: 'product-updates',
  'product-updates': 'product-updates',
  contact: 'contact',
}

const VALID_SECTION_IDS = new Set<string>(COMPANY_SECTIONS.map((s) => s.id))

const ACTIVATION_OFFSET_PX = 148

function parseHashSection(hash: string): CompanySectionId | null {
  const id = decodeURIComponent(hash.replace(/^#/, '')).trim()
  return VALID_SECTION_IDS.has(id) ? (id as CompanySectionId) : null
}

const WHAT_INFERXE_DOES: { step: string; icon: LucideIcon; title: string; body: string }[] = [
  {
    step: '01',
    icon: ListChecks,
    title: 'Understand the workload',
    body: 'Identify model, memory, performance and infrastructure requirements.',
  },
  {
    step: '02',
    icon: Cpu,
    title: 'Match GPU capacity',
    body: 'Evaluate compatible GPU options across available providers.',
  },
  {
    step: '03',
    icon: Activity,
    title: 'Deploy and monitor',
    body: 'Provision resources and track deployment, usage and cost.',
  },
]

const DIFFERENTIATORS: { icon: LucideIcon; title: string; body: string }[] = [
  {
    icon: Plug,
    title: 'Unified Platform',
    body: 'GPU infrastructure and LLM inference in one ecosystem.',
  },
  {
    icon: Globe2,
    title: 'Multi-Provider Access',
    body: 'Connect with different infrastructure and AI model providers.',
  },
  {
    icon: Gauge,
    title: 'Flexible Workloads',
    body: 'Choose resources and models based on application requirements.',
  },
  {
    icon: ServerCog,
    title: 'Cost and Usage Visibility',
    body: 'Monitor GPU spending, inference usage and performance.',
  },
]

const ABOUT_PILLARS: { icon: LucideIcon; title: string; body: string }[] = [
  {
    icon: Plug,
    title: 'Unified Access',
    body: 'Connect to GPU resources and LLM providers through a common platform.',
  },
  {
    icon: Gauge,
    title: 'Intelligent Selection',
    body: 'Evaluate GPU resources and AI models based on workload requirements, compatibility, cost and performance.',
  },
  {
    icon: ServerCog,
    title: 'Simplified Management',
    body: 'Manage deployments, inference requests, API keys and usage through unified workflows.',
  },
]

const COMPANY_WORKFLOW_STEPS: { step: string; icon: LucideIcon; title: string; body: string }[] = [
  {
    step: 'Step 1',
    icon: ListChecks,
    title: 'Define Your Workload',
    body: 'Identify the model, GPU memory, compute and performance requirements.',
  },
  {
    step: 'Step 2',
    icon: Cpu,
    title: 'Explore GPU Options',
    body: 'Discover compatible GPU resources across available providers.',
  },
  {
    step: 'Step 3',
    icon: Gauge,
    title: 'Compare and Select',
    body: 'Evaluate available options based on pricing, compatibility and performance information.',
  },
  {
    step: 'Step 4',
    icon: Activity,
    title: 'Deploy and Monitor',
    body: 'Provision GPU resources and manage deployment lifecycle and usage through the platform.',
  },
]

const LLM_WORKFLOW_STEPS: { step: string; icon: LucideIcon; title: string; body: string }[] = [
  {
    step: 'Step 1',
    icon: Cpu,
    title: 'Choose a Model',
    body: 'Explore available LLM providers and models.',
  },
  {
    step: 'Step 2',
    icon: Plug,
    title: 'Configure Access',
    body: 'Generate and manage API keys.',
  },
  {
    step: 'Step 3',
    icon: ListChecks,
    title: 'Send Requests',
    body: 'Integrate using the unified inference API.',
  },
  {
    step: 'Step 4',
    icon: Activity,
    title: 'Track Usage',
    body: 'Monitor requests, token consumption and performance.',
  },
]

const SUPPORT_CHANNELS: {
  icon: LucideIcon
  title: string
  body: string
  links: { label: string; to?: string; section?: CompanySectionId }[]
}[] = [
  {
    icon: Mail,
    title: 'General Enquiries',
    body: 'For questions about Inferxe and its platform.',
    links: [{ label: 'Contact us', section: 'contact' }],
  },
  {
    icon: BookOpen,
    title: 'Technical Support',
    body: 'Help with GPU deployments, LLM integration, API keys and inference issues.',
    links: [
      { label: 'Documentation', to: '/docs' },
      { label: 'FAQ', to: '/docs/faq' },
      { label: 'Support guide', to: '/docs/support' },
    ],
  },
  {
    icon: Briefcase,
    title: 'Business and Provider Enquiries',
    body: 'For organizations and GPU providers interested in working with Inferxe.',
    links: [{ label: 'Discuss partnerships', section: 'contact' }],
  },
]

function CompanyAside() {
  return (
    <Plate className="about-plate">
      <div className="about-plate__mark">
        <LogoMark size={64} />
      </div>
      <div>
        <span className="engrave">A product of</span>
        <b className="about-plate__name">{SITE.parent}</b>
        <small className="dim">{SITE.domain}</small>
      </div>
      <div className="about-plate__stage">
        <span className="chip chip--lime">
          {SITE.stage} · {SITE.updated}
        </span>
        <span className="chip">
          <Layers aria-hidden /> JarvisLabs adapter
        </span>
      </div>
    </Plate>
  )
}

function resolveActiveSection(): CompanySectionId {
  const scrollY = window.scrollY || window.pageYOffset || document.documentElement.scrollTop || 0
  const docHeight = document.documentElement.scrollHeight
  const winHeight = window.innerHeight

  if (scrollY <= 40) return 'overview'
  if (docHeight > winHeight && winHeight + scrollY >= docHeight - 40) {
    return 'contact'
  }

  const threshold = Math.max(ACTIVATION_OFFSET_PX, Math.round(winHeight * 0.35))
  let current: CompanySectionId = 'overview'
  for (const section of COMPANY_SECTIONS) {
    const el = document.getElementById(section.id)
    if (!el) continue
    if (el.getBoundingClientRect().top <= threshold) {
      current = section.id
    }
  }
  return current
}

function ContinuousCompanyPage() {
  const { hash } = useLocation()
  const initialSection = parseHashSection(hash) ?? 'overview'
  const [activeId, setActiveId] = useState<CompanySectionId>(initialSection)
  const activeIdRef = useRef<CompanySectionId>(initialSection)
  const lockRef = useRef<{ id: CompanySectionId; until: number } | null>(
    hash && initialSection !== 'overview' ? { id: initialSection, until: Date.now() + 900 } : null,
  )
  const rafRef = useRef<number | null>(null)

  const setActiveSafe = useCallback((next: CompanySectionId) => {
    if (activeIdRef.current !== next) {
      activeIdRef.current = next
      setActiveId(next)
    }
  }, [])

  const scrollToSection = useCallback(
    (id: CompanySectionId, pushHistory = true) => {
      const target = document.getElementById(id)
      setActiveSafe(id)
      lockRef.current = { id, until: Date.now() + 900 }

      if (pushHistory) {
        const nextHash = `#${id}`
        if (window.location.hash !== nextHash) {
          window.history.pushState(null, '', nextHash)
        }
      }

      if (id === 'overview' && !target) {
        window.scrollTo({ top: 0, behavior: 'smooth' })
        return
      }
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    },
    [setActiveSafe],
  )

  useEffect(() => {
    const hashSection = parseHashSection(hash)
    if (hashSection) {
      setActiveSafe(hashSection)
      lockRef.current = { id: hashSection, until: Date.now() + 900 }
    }
  }, [hash, setActiveSafe])

  useEffect(() => {
    const evaluateScroll = () => {
      rafRef.current = null
      const resolved = resolveActiveSection()
      const lock = lockRef.current
      if (lock && Date.now() < lock.until) {
        if (resolved === lock.id) {
          lockRef.current = null
          setActiveSafe(resolved)
        }
        return
      }
      lockRef.current = null
      setActiveSafe(resolved)
    }

    const scheduleEvaluate = () => {
      if (rafRef.current !== null) return
      if (typeof window.requestAnimationFrame === 'function') {
        rafRef.current = window.requestAnimationFrame(evaluateScroll)
      } else {
        evaluateScroll()
      }
    }

    let observer: IntersectionObserver | null = null
    if (typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(scheduleEvaluate, {
        rootMargin: '-96px 0px -35% 0px',
        threshold: [0, 0.15, 0.4, 0.7],
      })
      for (const s of COMPANY_SECTIONS) {
        const el = document.getElementById(s.id)
        if (el) observer.observe(el)
      }
    }

    const onHashOrPop = () => {
      const targetId = parseHashSection(window.location.hash) ?? 'overview'
      setActiveSafe(targetId)
      lockRef.current = { id: targetId, until: Date.now() + 900 }
      if (!window.location.hash) {
        window.scrollTo({ top: 0, behavior: 'smooth' })
      } else {
        document.getElementById(targetId)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }
    }

    window.addEventListener('scroll', scheduleEvaluate, { passive: true })
    window.addEventListener('resize', scheduleEvaluate, { passive: true })
    window.addEventListener('popstate', onHashOrPop)
    window.addEventListener('hashchange', onHashOrPop)

    return () => {
      observer?.disconnect()
      window.removeEventListener('scroll', scheduleEvaluate)
      window.removeEventListener('resize', scheduleEvaluate)
      window.removeEventListener('popstate', onHashOrPop)
      window.removeEventListener('hashchange', onHashOrPop)
      if (rafRef.current !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafRef.current)
      }
    }
  }, [setActiveSafe])

  usePageMeta(
    'Company',
    'Inferxe connects applications with GPU providers, helping teams identify suitable GPU resources based on workload requirements, cost and performance.',
  )

  return (
    <>
      <PageHero
        className="company-hero"
        crumb="Company"
        eyebrow="Company"
        title={['One platform for GPU compute', 'and LLM inference.']}
        lead="Inferxe connects applications with GPU infrastructure and multiple AI model providers, helping teams deploy compute resources and access AI models through one unified platform."
        image="/images/company-gpu-hero.jpg"
        focus="62% center"
        actions={
          <>
            <Button size="lg" arrow onClick={() => scrollToSection('contact')}>
              Get in touch
            </Button>
            <LinkButton to="/platform" variant="glass" size="lg">
              Explore the platform
            </LinkButton>
          </>
        }
        aside={<CompanyAside />}
      />

      <CompanyLayout activeId={activeId} onSelect={(id) => scrollToSection(id)}>
        {/* 1. Overview */}
        <section id="overview" className="company-section section section--tight">
          <div className="container">
            <SectionHead
              eyebrow="Overview"
              title="Three steps from workload to GPU."
              lead="Specify what your application needs rather than manually matching GPU SKUs."
            />
            <Stagger className="grid grid-3">
              {WHAT_INFERXE_DOES.map((item) => (
                <StaggerItem key={item.title}>
                  <Glass lift radius="m" className="pad company-card">
                    <div className="row row--between">
                      <span className="icon-tile icon-tile--sm">
                        <item.icon aria-hidden />
                      </span>
                      <span className="readout-label">{item.step}</span>
                    </div>
                    <h3 className="h3">{item.title}</h3>
                    <p>{item.body}</p>
                  </Glass>
                </StaggerItem>
              ))}
            </Stagger>
          </div>
        </section>

        {/* 2. Our Products */}
        <section id="our-products" className="company-section section section--tight">
          <div className="container">
            <SectionHead
              eyebrow="Our Products"
              title="Two core products on one unified platform."
              lead="Deploy dedicated or serverless GPU infrastructure and access multiple LLM providers through a single ecosystem."
            />
            <div className="grid grid-2">
              <Reveal>
                <Glass lift radius="m" className="pad company-card">
                  <span className="icon-tile icon-tile--sm">
                    <Cpu aria-hidden />
                  </span>
                  <h3 className="h3">GPU Marketplace</h3>
                  <p>
                    Discover, compare and deploy GPU resources across providers based on workload requirements, availability, pricing and performance.
                  </p>
                  <ul className="muted" style={{ marginTop: 12, paddingLeft: 18, display: 'grid', gap: 6 }}>
                    <li>GPU discovery and comparison</li>
                    <li>Workload-based GPU selection</li>
                    <li>Dedicated and Serverless GPU deployment</li>
                    <li>Deployment lifecycle monitoring</li>
                    <li>Usage and billing management</li>
                  </ul>
                  <div className="company-card__foot">
                    <Link to="/gpus" className="company-link">
                      Explore GPU Marketplace <ArrowRight aria-hidden />
                    </Link>
                  </div>
                </Glass>
              </Reveal>
              <Reveal delay={0.08}>
                <Glass lift radius="m" className="pad company-card">
                  <span className="icon-tile icon-tile--sm">
                    <Plug aria-hidden />
                  </span>
                  <h3 className="h3">LLM Inference</h3>
                  <p>
                    Access multiple large language model providers through a unified API, compare models and manage inference usage from one platform.
                  </p>
                  <ul className="muted" style={{ marginTop: 12, paddingLeft: 18, display: 'grid', gap: 6 }}>
                    <li>Unified API access to multiple LLM providers</li>
                    <li>Model selection and comparison</li>
                    <li>API key management</li>
                    <li>Inference request management</li>
                    <li>Token usage and analytics</li>
                    <li>Request history and monitoring</li>
                  </ul>
                  <div className="company-card__foot">
                    <Link to="/llm" className="company-link">
                      Explore LLM Inference <ArrowRight aria-hidden />
                    </Link>
                  </div>
                </Glass>
              </Reveal>
            </div>
          </div>
        </section>

        {/* 3. About Inferxe */}
        <section id="about-inferxe" className="company-section section section--tight">
          <div className="container">
            <SectionHead
              eyebrow="About Inferxe"
              title="Making AI infrastructure simpler and more accessible."
              lead="Inferxe is a unified platform that connects applications with GPU infrastructure and multiple AI model providers. It simplifies GPU resource discovery and deployment while providing a common interface to access, compare and manage LLM inference services."
            />
            <Stagger className="grid grid-3">
              {ABOUT_PILLARS.map((item) => (
                <StaggerItem key={item.title}>
                  <Glass lift radius="m" className="pad company-card">
                    <span className="icon-tile icon-tile--sm">
                      <item.icon aria-hidden />
                    </span>
                    <h3 className="h3">{item.title}</h3>
                    <p>{item.body}</p>
                  </Glass>
                </StaggerItem>
              ))}
            </Stagger>

            <div className="split company-subsection">
              <div>
                <SectionHead
                  eyebrow="Purpose"
                  title={
                    <>
                      Focus on your application, <span className="grad-text">not GPU SKUs</span>.
                    </>
                  }
                />
                <Reveal delay={0.1}>
                  <p className="lead">
                    Inferxe does not own physical GPUs. Built by {SITE.parent}, it serves as an intermediary layer between AI applications and infrastructure providers.
                  </p>
                </Reveal>
                <Reveal delay={0.16}>
                  <p className="muted mt-2">
                    Our goal is to let teams specify workload requirements once and evaluate compatible GPU options with clear cost and performance visibility.
                  </p>
                </Reveal>
              </div>
              <Reveal x={30}>
                <div className="photo-card glass glass--m">
                  <img src="/images/team.webp" alt="Engineers collaborating around laptops" loading="lazy" />
                  <div className="photo-card__cap">
                    <span className="engrave">A product of {SITE.parent}</span>
                  </div>
                </div>
              </Reveal>
            </div>
          </div>
        </section>

        {/* 4. How It Works */}
        <section id="how-it-works" className="company-section section section--tight">
          <div className="container">
            <SectionHead
              eyebrow="How It Works"
              title="Clear workflows for GPU compute and LLM inference."
              lead="Follow a straightforward four-step workflow for either GPU infrastructure or LLM inference."
            />
            <h3 className="h3" style={{ marginBottom: 12 }}>GPU Marketplace Workflow</h3>
            <Stagger className="grid grid-4">
              {COMPANY_WORKFLOW_STEPS.map((s) => (
                <StaggerItem key={s.step}>
                  <Glass lift radius="m" className="pad company-card">
                    <div className="row row--between">
                      <span className="icon-tile icon-tile--sm">
                        <s.icon aria-hidden />
                      </span>
                      <span className="readout-label">{s.step}</span>
                    </div>
                    <h3 className="h3">{s.title}</h3>
                    <p>{s.body}</p>
                  </Glass>
                </StaggerItem>
              ))}
            </Stagger>

            <div className="company-subsection">
              <h3 className="h3" style={{ marginBottom: 12 }}>LLM Inference Workflow</h3>
              <Stagger className="grid grid-4">
                {LLM_WORKFLOW_STEPS.map((s) => (
                  <StaggerItem key={s.step}>
                    <Glass lift radius="m" className="pad company-card">
                      <div className="row row--between">
                        <span className="icon-tile icon-tile--sm">
                          <s.icon aria-hidden />
                        </span>
                        <span className="readout-label">{s.step}</span>
                      </div>
                      <h3 className="h3">{s.title}</h3>
                      <p>{s.body}</p>
                    </Glass>
                  </StaggerItem>
                ))}
              </Stagger>
            </div>

            <div className="grid grid-2 company-subsection">
              <Reveal>
                <Glass radius="m" className="pad company-card">
                  <span className="chip chip--lime">Available in MVP</span>
                  <h3 className="h3">Current capabilities</h3>
                  <p>
                    Workload VRAM and GPU fit estimation, GPU and LLM catalog exploration, API key and SSH key management, JarvisLabs and mock provider adapters, and usage tracking.
                  </p>
                  <div className="company-card__foot">
                    <Link to="/docs" className="company-link">
                      Read documentation <ArrowRight aria-hidden />
                    </Link>
                  </div>
                </Glass>
              </Reveal>
              <Reveal delay={0.08}>
                <Glass radius="m" className="pad company-card" variant="deep">
                  <span className="chip">Planned</span>
                  <h3 className="h3">Upcoming expansion</h3>
                  <p>
                    Additional cloud GPU provider adapters, automated multi-provider failover and live telemetry-driven routing across regions.
                  </p>
                  <div className="company-card__foot">
                    <Link to="/how-it-works#simulator" className="company-link">
                      Try routing simulator <ArrowRight aria-hidden />
                    </Link>
                    <Link to="/roadmap" className="company-link">
                      View roadmap <ArrowRight aria-hidden />
                    </Link>
                  </div>
                </Glass>
              </Reveal>
            </div>
          </div>
        </section>

        {/* 5. Why Inferxe */}
        <section id="why-inferxe" className="company-section section section--tight">
          <div className="container">
            <SectionHead
              eyebrow="Why Inferxe"
              title="What makes Inferxe different"
              lead="Focused on clear placement and inference decisions rather than locking you into one provider."
            />
            <Stagger className="grid grid-4">
              {DIFFERENTIATORS.map((d) => (
                <StaggerItem key={d.title}>
                  <Glass lift radius="m" className="pad company-card">
                    <span className="icon-tile icon-tile--sm">
                      <d.icon aria-hidden />
                    </span>
                    <h3 className="h3">{d.title}</h3>
                    <p>{d.body}</p>
                  </Glass>
                </StaggerItem>
              ))}
            </Stagger>
          </div>
        </section>

        {/* 6. Customer Stories */}
        <section id="customer-stories" className="company-section section section--tight">
          <div className="container">
            <SectionHead
              eyebrow="Customer Stories"
              title="Built to simplify GPU infrastructure."
              lead="Verified customer deployments and case studies will be published here as early-access teams move into production."
            />
            <Reveal>
              <Glass radius="m" className="pad-l company-empty" variant="deep">
                <span className="chip chip--lime">
                  {SITE.stage} · {SITE.updated}
                </span>
                <h3 className="h3">Verified stories coming soon</h3>
                <p>
                  We only publish real customer feedback, deployments and results. As early-access teams complete production workloads on Inferxe, their stories will appear here.
                </p>
                <div className="row row--wrap" style={{ gap: 12 }}>
                  <Button arrow onClick={() => scrollToSection('contact')}>
                    Share your workload
                  </Button>
                  <LinkButton to="/platform" variant="glass">
                    Explore the platform
                  </LinkButton>
                </div>
              </Glass>
            </Reveal>
          </div>
        </section>

        {/* 5. Support */}
        <section id="support" className="company-section section section--tight">
          <div className="container">
            <SectionHead
              eyebrow="Support"
              title="Here to help you move forward."
              lead="Choose the option that best fits your question — whether you are exploring Inferxe, building on the platform, or supplying GPU capacity."
            />
            <Stagger className="grid grid-3">
              {SUPPORT_CHANNELS.map((ch) => (
                <StaggerItem key={ch.title}>
                  <Glass lift radius="m" className="pad company-card">
                    <span className="icon-tile icon-tile--sm">
                      <ch.icon aria-hidden />
                    </span>
                    <h3 className="h3">{ch.title}</h3>
                    <p>{ch.body}</p>
                    <div className="company-card__foot">
                      {ch.links.map((l) =>
                        l.section ? (
                          <a
                            key={l.label}
                            href={`#${l.section}`}
                            className="company-link"
                            onClick={(e) => {
                              e.preventDefault()
                              scrollToSection(l.section!)
                            }}
                          >
                            {l.label} <ArrowRight aria-hidden />
                          </a>
                        ) : (
                          <Link key={l.to! + l.label} to={l.to!} className="company-link">
                            {l.label} <ArrowRight aria-hidden />
                          </Link>
                        ),
                      )}
                    </div>
                  </Glass>
                </StaggerItem>
              ))}
            </Stagger>
          </div>
        </section>

        {/* 6. Product Updates */}
        <section id="product-updates" className="company-section section section--tight">
          <div className="container">
            <SectionHead
              eyebrow="Product Updates"
              title="What's new at Inferxe."
              lead="Announcements on GPU provider integrations, model availability and platform improvements."
            />
            <Reveal>
              <Glass radius="m" className="pad-l company-empty" variant="deep">
                <span className="chip chip--lime">
                  {SITE.stage} · {SITE.updated}
                </span>
                <h3 className="h3">No public release notes published yet</h3>
                <p>
                  Inferxe is currently in MVP development. Confirmed platform releases and provider integration announcements will be listed here from newest to oldest once published.
                </p>
                <div className="row row--wrap" style={{ gap: 12 }}>
                  <LinkButton to="/roadmap" arrow>
                    View planned roadmap
                  </LinkButton>
                  <LinkButton to="/docs" variant="glass">
                    Read documentation
                  </LinkButton>
                  <Button variant="ghost" onClick={() => scrollToSection('contact')}>
                    Request early access
                  </Button>
                </div>
              </Glass>
            </Reveal>
          </div>
        </section>

        {/* 7. Contact */}
        <section id="contact" className="company-section section section--tight">
          <div className="container">
            <SectionHead
              eyebrow="Contact"
              title="Let's find the right compute for your workload."
              lead="Tell us what you are building. Our team will review your requirements and help identify suitable GPU resources."
            />
            <ContactSection supportHref="#support" />
          </div>
        </section>
      </CompanyLayout>
    </>
  )
}

export default function Company() {
  const { section } = useParams<{ section?: string }>()
  if (section) {
    const mapped = LEGACY_SECTION_HASH[section]
    return <Navigate to={mapped ? `/company#${mapped}` : '/company'} replace />
  }
  return <ContinuousCompanyPage />
}
