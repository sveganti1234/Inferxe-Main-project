import { ArrowRight, Globe2, Mail, Plug, Sparkles } from 'lucide-react'
import { Link } from 'react-router-dom'
import { Glass } from './ui/Glass'
import { Reveal, Stagger, StaggerItem } from './ui/Reveal'
import { ContactForm } from './widgets/ContactForm'
import { SITE } from '../data/site'

const NEXT = [
  { t: 'Submit your requirements.', d: 'Share your workload details, model or enquiry through the form.' },
  { t: 'Our team reviews your workload.', d: 'We evaluate your constraints, compatibility needs and goals.' },
  { t: 'We discuss suitable options.', d: 'We follow up with relevant GPU configurations and next steps.' },
]

/**
 * Shared Contact form + next-steps column reused by both the Company page's
 * #contact section and the standalone /contact route.
 */
export function ContactSection({ supportHref = '/company#support' }: { supportHref?: string }) {
  return (
    <div className="contact">
      <Reveal>
        <ContactForm />
      </Reveal>

      <Stagger className="contact__side" stagger={0.1}>
        <StaggerItem>
          <Glass className="pad-l" radius="m">
            <span className="eyebrow">What happens next</span>
            <ol className="next">
              {NEXT.map((n, i) => (
                <li key={n.t}>
                  <span className="next__n">{i + 1}</span>
                  <div>
                    <b>{n.t}</b>
                    <p>{n.d}</p>
                  </div>
                </li>
              ))}
            </ol>
          </Glass>
        </StaggerItem>

        <StaggerItem>
          <Glass className="pad-l" radius="m" variant="lime">
            <div className="row" style={{ gap: 12 }}>
              <span className="icon-tile icon-tile--sm">
                <Plug />
              </span>
              <h3 className="h3">Run GPU capacity?</h3>
            </div>
            <p className="muted mt-2">
              Inferxe handles both GPU infrastructure and LLM inference enquiries. Operate GPU infrastructure and want to connect through a provider adapter? Select “GPU Provider Partnership” in the form.
            </p>
          </Glass>
        </StaggerItem>

        <StaggerItem>
          <Glass className="pad-l contact__facts" radius="m">
            <ul>
              <li>
                <Globe2 aria-hidden />
                <a href={SITE.url}>{SITE.domain}</a>
              </li>
              {SITE.contactEmail && (
                <li>
                  <Mail aria-hidden />
                  <a href={`mailto:${SITE.contactEmail}`}>{SITE.contactEmail}</a>
                </li>
              )}
              <li>
                <Sparkles aria-hidden />
                <span>
                  {SITE.name}, a product of {SITE.parent} · {SITE.stage}
                </span>
              </li>
            </ul>
            <div className="mt-2">
              <Link to={supportHref} className="company-link">
                Need docs or technical support? <ArrowRight aria-hidden />
              </Link>
            </div>
          </Glass>
        </StaggerItem>
      </Stagger>
    </div>
  )
}
