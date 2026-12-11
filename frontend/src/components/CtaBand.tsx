import { Reveal } from './ui/Reveal'
import { Glass } from './ui/Glass'
import { LinkButton } from './ui/Button'

export function CtaBand({
  eyebrow = 'Request access',
  title = 'Stop mapping workloads to GPU SKUs.',
  lead = 'Describe what your workload needs. Inferxe handles compatibility, placement and provisioning — and shows you the cost before you commit.',
  image = '/images/circuit-glass.webp',
  primaryLabel = 'Request access',
  primaryTo = '/contact',
  secondaryLabel = 'See how it works',
  secondaryTo = '/how-it-works',
}: {
  eyebrow?: string
  title?: string
  lead?: string
  image?: string
  primaryLabel?: string
  primaryTo?: string
  secondaryLabel?: string
  secondaryTo?: string
}) {
  return (
    <section className="section cta">
      <div className="container">
        <Reveal>
          <Glass className="cta__card" variant="deep">
            <img className="cta__img" src={image} alt="" loading="lazy" />
            <div className="cta__shade" aria-hidden />
            <div className="cta__body">
              <span className="eyebrow">{eyebrow}</span>
              <h2 className="h2">{title}</h2>
              <p className="lead">{lead}</p>
              <div className="row row--wrap">
                <LinkButton to={primaryTo} size="lg" arrow>
                  {primaryLabel}
                </LinkButton>
                <LinkButton to={secondaryTo} variant="glass" size="lg">
                  {secondaryLabel}
                </LinkButton>
              </div>
            </div>
          </Glass>
        </Reveal>
      </div>
    </section>
  )
}
