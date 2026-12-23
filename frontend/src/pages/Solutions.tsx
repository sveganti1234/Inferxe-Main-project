import { motion } from 'framer-motion'
import { ChevronRight } from 'lucide-react'
import { useRef } from 'react'
import { Link } from 'react-router-dom'
import { AudienceChapters } from '../components/solutions/AudienceChapters'
import { ComputeExperience } from '../components/solutions/ComputeExperience'
import { GpuMissionMap } from '../components/solutions/GpuMissionMap'
import { LinkButton } from '../components/ui/Button'
import { SplitHeading } from '../components/ui/Reveal'
import { CinematicDigitalUniverse } from '../components/visuals/CinematicDigitalUniverse'
import { usePageMeta } from '../lib/hooks'

export default function Solutions() {
  usePageMeta('Solutions', 'Inferxe for developers, enterprises, applications and researchers: GPU selection, managed deployment, LLM inference, cost estimation and lifecycle control.')
  const heroRef = useRef<HTMLElement>(null)

  return (
    <>
      <section ref={heroRef} className="page-hero solutions-hero">
        <CinematicDigitalUniverse hostRef={heroRef} />

        <div className="container solutions-hero__inner">
          <div className="page-hero__copy">
            <motion.nav className="crumbs" aria-label="Breadcrumb" initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.6 }}>
              <Link to="/">Home</Link>
              <ChevronRight aria-hidden />
              <span aria-current="page">Solutions</span>
            </motion.nav>
            <motion.span className="eyebrow" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.6, delay: 0.05 }}>
              Solutions
            </motion.span>
            <SplitHeading lines={['Intelligence meets', 'infrastructure.']} accentLast className="h1 page-hero__title solutions-hero__title" delay={0.1} />
            <motion.p className="lead solutions-hero__lead" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.8, delay: 0.45 }}>
              One unified platform to discover, compare and access powerful AI models and GPU infrastructure. Simplify LLM inference, explore compute resources, and find the right solutions to build, run and scale your AI workloads.
            </motion.p>
            <motion.div className="row row--wrap page-hero__actions" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.8, delay: 0.6 }}>
              <LinkButton to="/contact" size="lg" arrow>
                Request access
              </LinkButton>
              <LinkButton href="#solutions-overview" variant="glass" size="lg">
                Explore solutions
              </LinkButton>
            </motion.div>
          </div>
          <div className="solutions-hero__stage" aria-hidden="true" />
        </div>
      </section>

      <AudienceChapters />

      <GpuMissionMap />

      <ComputeExperience />
    </>
  )
}
