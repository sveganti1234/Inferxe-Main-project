import { Link } from 'react-router-dom'
import { ArrowRight, Wallet } from 'lucide-react'
import { fetchWalletBalance } from '../data/serviceClients'
import { useAsyncResource } from '../data/useAsyncResource'

function formatInr(amount: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount)
}

export function SidebarWalletCard({
  billingHref = '/dashboard/app/billing',
  addCreditsHref = '/dashboard/app/billing?add=money',
  onNavigate,
}: {
  billingHref?: string
  addCreditsHref?: string
  onNavigate?: () => void
}) {
  const walletRes = useAsyncResource(fetchWalletBalance, { cacheKey: 'wallet' })
  const data = walletRes.state.data
  const totalBalance = data?.balance ?? null
  const availableBalance = data?.availableBalance ?? null
  const heldAmount = data?.heldAmount ?? 0
  const isLoading = walletRes.state.status === 'loading' && totalBalance === null

  return (
    <div className="cx-side-wallet" aria-label="Wallet summary">
      <div className="cx-side-wallet__head">
        <span className="cx-side-wallet__title">
          <Wallet size={13} aria-hidden="true" />
          Wallet
        </span>
      </div>
      <div className="cx-side-wallet__balance">
        {isLoading ? 'Loading…' : totalBalance !== null ? formatInr(totalBalance) : '₹0.00'}
      </div>
      <div className="cx-side-wallet__sub">
        {heldAmount > 0 && availableBalance !== null
          ? `${formatInr(availableBalance)} available · ${formatInr(heldAmount)} reserved`
          : 'Total balance'}
      </div>
      <Link to={addCreditsHref} className="cx-side-wallet__cta" onClick={onNavigate}>
        Add credits
      </Link>
      <Link to={billingHref} className="cx-side-wallet__link" onClick={onNavigate}>
        View transactions <ArrowRight size={12} aria-hidden="true" />
      </Link>
    </div>
  )
}
