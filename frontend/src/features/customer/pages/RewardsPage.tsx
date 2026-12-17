/**
 * Rewards & Discounts — Thin wrapper delegating to RewardsSection.
 */
import { Link } from 'react-router-dom'
import { ArrowLeft } from 'lucide-react'
import { usePageMeta } from '../../../lib/hooks'
import { getSection } from '../navigation'
import { RewardsSection } from '../ui/RewardsSection'

export default function RewardsPage() {
  const section = getSection('rewards')
  usePageMeta(section.label, section.description)

  return (
    <div className="cx-page-stack">
      <header className="cx-page-header">
        <div>
          <div className="cx-page-header__kicker">
            <span className="cx-breadcrumb-trail">Customer Portal / Rewards & Discounts</span>
            <Link to="/dashboard/app" className="cx-backlink cx-backlink-right">
              <ArrowLeft size={14} /> Back to overview
            </Link>
          </div>
          <h1 className="cx-page-title">Rewards & Discounts</h1>
          <p className="cx-page-desc">Referral discounts, coupon codes and creator trial codes.</p>
        </div>
      </header>

      <RewardsSection />
    </div>
  )
}
