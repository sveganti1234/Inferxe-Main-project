/**
 * Usage & Analytics — Direct route wrapper delegating telemetry rendering to UsageAnalyticsSection.
 */
import { ArrowLeft } from 'lucide-react'
import { usePageMeta } from '../../../lib/hooks'
import { useCustomerWorkspace } from '../data/WorkspaceContext'
import { getSection } from '../navigation'
import { signOutToLogin } from '../shell/CustomerShell'
import { UsageAnalyticsSection } from '../ui/UsageAnalyticsSection'
import { ButtonLink, Card } from '../ui/primitives'
import { ErrorState, LoadingBlock } from '../ui/states'

export default function UsagePage() {
  const section = getSection('usage')
  usePageMeta('Usage & Analytics · Inferxe', section.description)
  const { state, workspace, refresh } = useCustomerWorkspace()

  if (state.status === 'error' && !workspace) {
    return (
      <div className="cx-analytics-page">
        <div className="cx-page-breadcrumb">
          <span>Customer Portal</span>
          <span className="cx-page-breadcrumb__sep">/</span>
          <span className="cx-page-breadcrumb__curr">Usage & Analytics</span>
        </div>
        <Card>
          <ErrorState
            error={state.error}
            onRetry={refresh}
            onSignIn={() => void signOutToLogin()}
            what="your usage and analytics telemetry"
          />
        </Card>
      </div>
    )
  }

  if (state.status === 'loading' && !workspace) {
    return (
      <div className="cx-analytics-page">
        <div className="cx-page-breadcrumb">
          <span>Customer Portal</span>
          <span className="cx-page-breadcrumb__sep">/</span>
          <span className="cx-page-breadcrumb__curr">Usage & Analytics</span>
        </div>
        <Card>
          <LoadingBlock lines={6} label="Loading inference telemetry & analytics..." />
        </Card>
      </div>
    )
  }

  return (
    <div className="cx-analytics-page">
      <div className="cx-page-breadcrumb">
        <span>Customer Portal</span>
        <span className="cx-page-breadcrumb__sep">/</span>
        <span className="cx-page-breadcrumb__curr">Usage & Analytics</span>
      </div>

      <div className="cx-page-header">
        <div className="cx-page-header__main">
          <h1>Usage & Analytics</h1>
          <p className="cx-page-header__desc">Review illustrative request, token, latency and spend metrics.</p>
        </div>
        <div className="cx-page-header__actions">
          <ButtonLink to="/dashboard/app" variant="ghost" size="sm">
            <ArrowLeft size={15} /> Back to overview
          </ButtonLink>
        </div>
      </div>

      <UsageAnalyticsSection />
    </div>
  )
}
