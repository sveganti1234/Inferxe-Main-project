/**
 * Former Payment & Checkout page. GPU time is now bought on the Deployments page: the deployment service quotes the
 * price (coupons and 18% GST), holds it on the prepaid wallet and settles it when the deployment stops, and creates the
 * order itself. This page keeps old links (Payments menu, Rewards coupons, saved URLs) working by forwarding to it.
 */
import { useSearchParams } from 'react-router-dom'
import { ArrowRight, Rocket } from 'lucide-react'
import { usePageMeta } from '../../../lib/hooks'
import { getSection } from '../navigation'
import { ButtonLink, Card } from '../ui/primitives'

/** Deployments URL for an old checkout link: the GPU listing and coupon carry over; the create dialog opens. */
export function deploymentsUrlForCheckout(searchParams: URLSearchParams): string {
  const next = new URLSearchParams({ action: 'new' })
  const listingId = searchParams.get('gpu') || searchParams.get('id')
  if (listingId) next.set('listing_id', listingId)
  const coupon = (searchParams.get('coupon') || '').trim().toUpperCase()
  if (coupon) next.set('coupon', coupon)
  return `/dashboard/app/deployments?${next.toString()}`
}

export default function CheckoutPage() {
  const section = getSection('checkout')
  usePageMeta(section.label, section.description)
  const [searchParams] = useSearchParams()

  return (
    <div className="cx-page">
      <Card className="cx-checkout-card">
        <div className="cx-checkout-card-header">
          <h1 className="cx-title">
            <Rocket size={18} aria-hidden="true" /> GPU checkout has moved to Deployments
          </h1>
        </div>
        <p className="cx-subtitle">
          Choose a GPU and a duration on the Deployments page. It shows the price with any coupon and GST, holds the
          amount on your prepaid wallet, and settles only what you use when the deployment stops. Your order appears in
          Orders automatically.
        </p>
        <ButtonLink to={deploymentsUrlForCheckout(searchParams)} variant="primary">
          Continue to Deployments <ArrowRight size={15} />
        </ButtonLink>
      </Card>
    </div>
  )
}
