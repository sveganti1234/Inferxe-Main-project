import { ContactSection } from '../components/ContactSection'
import { PageHero } from '../components/PageHero'
import { usePageMeta } from '../lib/hooks'

export default function Contact() {
  usePageMeta(
    'Contact',
    'Tell us what you are building. Our team will review your requirements and help identify suitable GPU resources.',
  )
  return (
    <>
      <PageHero
        crumb="Contact"
        crumbParent={{ label: 'Company', to: '/company' }}
        eyebrow="Contact"
        title={["Let's find the right compute", 'for your workload.']}
        lead="Tell us what you are building. Our team will review your requirements and help identify suitable GPU resources."
        image="/images/laptop-dark.webp"
        focus="center 50%"
      />

      <section className="section">
        <div className="container">
          <ContactSection supportHref="/company#support" />
        </div>
      </section>
    </>
  )
}
