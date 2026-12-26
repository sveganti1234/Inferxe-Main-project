/**
 * Shared GPU listing card, comparison modal, and health-readiness modal used by both
 * GPU Marketplace (`GpusPage`) and Saved Hardware Wishlist (`WishlistPage`) so cards
 * share the exact same box shape, size, specs, health indicator, and actions.
 */
import { useState } from 'react'
import {
  Cpu,
  Heart,
  Share2,
} from 'lucide-react'
import {
  convertCurrency,
  formatMoney,
  normalizeCurrency,
  type CurrencyCode,
} from '../../../lib/currency'
import type { ListingView } from '../data/marketplace'
import { formatInteger } from '../data/selectors'
import { Dialog } from './Dialog'
import { Button, Card, StatusPill, type PillTone } from './primitives'
import { useTilt } from './useTilt'

export function formatGpuHourlyPrice(
  hourlyPrice: number | null,
  sourceCurrency: string | null,
  displayCurrency: CurrencyCode,
): string {
  if (hourlyPrice === null) return 'Price not listed'
  const from = normalizeCurrency(sourceCurrency, 'INR')
  const converted = convertCurrency(hourlyPrice, from, displayCurrency)
  const isWhole = Math.abs(converted - Math.round(converted)) < 0.005
  const formatted = formatMoney(converted, displayCurrency, {
    minimumFractionDigits: displayCurrency === 'INR' && isWhole ? 0 : 2,
    maximumFractionDigits: 2,
  })
  return `${formatted.replace(/\.00$/, '')}/hr`
}

export function GpuListingCard({
  listing,
  displayCurrency,
  healthItem,
  saved,
  busy,
  isCompared,
  onToggleSaved,
  onToggleCompare,
  onDeploy,
  onShare,
  onCheckHealth: _onCheckHealth,
}: {
  listing: ListingView
  displayCurrency: CurrencyCode
  healthItem?: { health_status?: string; health_score?: number | null }
  saved: boolean
  busy: boolean
  isCompared: boolean
  onToggleSaved: () => void
  onToggleCompare: () => void
  onDeploy: () => void
  onShare: () => void
  onCheckHealth: () => void
}) {
  const specs: Array<[string, string]> = [
    ['VRAM', listing.vram],
    ['Architecture', listing.architecture],
    ['Bandwidth', listing.bandwidth],
    ['TFLOPS', listing.tflops],
  ].filter((s): s is [string, string] => Boolean(s[1]))

  const label = `${listing.gpuModel}${listing.providerName ? ` from ${listing.providerName}` : ''}`
  const statusTone: PillTone =
    listing.status?.toLowerCase() === 'available'
      ? 'success'
      : listing.status?.toLowerCase() === 'maintenance'
      ? 'warning'
      : 'neutral'

  const tilt = useTilt()

  const listingStatus = (listing.status || '').toLowerCase()
  const rawHealth =
    healthItem?.health_status ||
    (listingStatus === 'maintenance' || listingStatus === 'paused' ? 'warning' : 'healthy')
  const scoreText = healthItem?.health_score != null ? ` (${healthItem.health_score}%)` : ''
  const badgeColor =
    rawHealth === 'critical' || rawHealth === 'unavailable'
      ? '#EF4444'
      : rawHealth === 'warning' || listingStatus === 'maintenance' || listingStatus === 'paused'
      ? '#F59E0B'
      : '#10B981'
  const badgeText =
    listingStatus === 'maintenance'
      ? `Maintenance${scoreText}`
      : listingStatus === 'paused'
      ? `Paused${scoreText}`
      : rawHealth === 'warning'
      ? `Health Warning${scoreText}`
      : rawHealth === 'critical' || rawHealth === 'unavailable'
      ? `Health ${rawHealth}${scoreText}`
      : scoreText
        ? `Health${scoreText}`
        : 'Provider Status'

  const adminCapacityStatus = String(
    (listing as any).adminCapacityStatus || (listing as any).admin_capacity_status || '',
  ).toLowerCase()
  const effectiveStatus =
    adminCapacityStatus === 'paused' || adminCapacityStatus === 'maintenance'
      ? adminCapacityStatus
      : listingStatus
  const healthStatus = (healthItem?.health_status || '').toLowerCase()
  const blockedByStatus = effectiveStatus === 'paused' || effectiveStatus === 'maintenance'
  const blockedByHealth = healthStatus === 'critical' || healthStatus === 'unavailable'
  const blockedBySample = Boolean(listing.isSample)
  const blockedByOffer = Boolean(listing.deployDisabled)
  const deployDisabled = blockedByStatus || blockedByHealth || blockedBySample || blockedByOffer
  const deployLabel =
    blockedBySample
      ? 'Demo Sample — Not Deployable'
      : effectiveStatus === 'maintenance'
      ? 'Under Maintenance'
      : effectiveStatus === 'paused'
      ? 'Paused'
      : blockedByOffer
      ? 'No Active Provider Offer'
      : blockedByHealth
      ? 'Health Unavailable'
      : 'Select & Deploy →'

  return (
    <div className="cx-tilt" {...tilt}>
      <Card as="article" className="cx-listing" aria-label={label}>
        <div className="cx-listing__top-row">
          <span className="cx-listing__icon-badge" aria-hidden="true">
            <Cpu size={19} />
          </span>
          <StatusPill tone={statusTone} dot>
            {listing.status || (listing.quantity && listing.quantity > 0 ? 'Available' : 'Paused')}
          </StatusPill>
          <div className="cx-listing__actions">
            <button
              type="button"
              className={`cx-listing__iconbtn ${saved ? 'cx-listing__iconbtn--active' : ''}`}
              onClick={onToggleSaved}
              disabled={busy}
              aria-busy={busy || undefined}
              aria-pressed={saved}
              aria-label={saved ? `Remove ${label} from saved listings` : `Save ${label}`}
              title={saved ? 'Remove from Wishlist' : 'Save to Wishlist'}
            >
              <Heart size={15} fill={saved ? '#ef4444' : 'none'} color={saved ? '#ef4444' : 'currentColor'} />
            </button>
            <button
              type="button"
              className="cx-listing__iconbtn"
              onClick={onShare}
              aria-label={`Share ${label} listing`}
              title="Share listing"
            >
              <Share2 size={15} />
            </button>
          </div>
        </div>

        <div className="cx-listing__titles">
          <h3 className="cx-listing__model">{listing.gpuModel}</h3>
          <p className="cx-listing__subtitle">
            {listing.vram ? `${listing.vram} VRAM` : 'Custom VRAM'} • {listing.region || 'Sovereign Node'}
          </p>
        </div>

        <div className="cx-listing__chips">
          {listing.providerName ? <StatusPill>{listing.providerName}</StatusPill> : null}
          {listing.architecture ? <StatusPill tone="info">{listing.architecture}</StatusPill> : null}
          {listing.dataSource === 'mock' ? <StatusPill tone="info">Dev Mock Provider</StatusPill> : null}
          {listing.isSample ? <StatusPill tone="warning">Demo Sample</StatusPill> : null}
        </div>
        {listing.unavailableReason && !listing.isSample ? (
          <p className="cx-hint" role="note" style={{ marginTop: 4 }}>
            {listing.unavailableReason}
          </p>
        ) : null}

        {specs.length > 0 ? (
          <dl className="cx-kv cx-listing__specs">
            {specs.map(([k, v]) => (
              <div key={k} className="cx-listing__spec">
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        ) : null}

        <div className="cx-listing__metrics">
          <div>
            <span className="cx-listing__metric-label">INVENTORY</span>
            <strong className="cx-listing__metric-val">
              {listing.quantity === null ? 'Quantity not listed' : `${formatInteger(listing.quantity)} GPUs`}
            </strong>
          </div>
          <div>
            <span className="cx-listing__metric-label">HOURLY RATE</span>
            <strong className="cx-listing__metric-val cx-listing__metric-val--price">
              {formatGpuHourlyPrice(listing.hourlyPrice, listing.currency, displayCurrency)}
            </strong>
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '8px 0 4px',
            borderTop: '1px solid rgba(255,255,255,0.06)',
            marginTop: '8px',
          }}
        >
          <span
            style={{
              fontSize: '12px',
              color: badgeColor,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              fontWeight: '600',
            }}
          >
            {badgeText}
          </span>
        </div>

        <div className="cx-listing__actions-bar">
          <Button
            variant="primary"
            className="cx-listing__btn-deploy"
            onClick={onDeploy}
            disabled={deployDisabled}
            aria-label={`Select and deploy ${listing.gpuModel}`}
          >
            {deployLabel}
          </Button>
          <Button
            variant={isCompared ? 'primary' : 'secondary'}
            size="sm"
            onClick={onToggleCompare}
            aria-pressed={isCompared}
            title={isCompared ? 'Remove from comparison' : 'Add to side-by-side comparison'}
          >
            {isCompared ? 'Compared' : 'Compare'}
          </Button>
        </div>
      </Card>
    </div>
  )
}

export async function shareGpuListingLink(listing: ListingView): Promise<{ tone: 'success' | 'error'; text: string }> {
  const url = `${window.location.origin}/dashboard/app/gpus?gpu=${encodeURIComponent(listing.id)}`
  if (navigator.share) {
    try {
      await navigator.share({
        title: `Inferxe · ${listing.gpuModel}`,
        text: `Reserve ${listing.gpuModel} (${listing.vram || ''}) on Inferxe sovereign GPU marketplace.`,
        url,
      })
      return { tone: 'success', text: `Shared ${listing.gpuModel} listing!` }
    } catch {
      // Fallback to clipboard
    }
  }
  try {
    await navigator.clipboard.writeText(url)
    return { tone: 'success', text: `Listing link for ${listing.gpuModel} copied to clipboard!` }
  } catch {
    return { tone: 'error', text: 'Could not copy link to clipboard.' }
  }
}

export function useGpuHealthDiagnostics() {
  const [showHealthModal, setShowHealthModal] = useState(false)
  return {
    resolveHealthItem: (_listing: ListingView) => undefined,
    showHealthModal,
    setShowHealthModal,
    selectedHealthGpu: null as ListingView | null,
    healthReport: null,
    healthLoading: false,
    selectedModelPreset: 'llama3-8b',
    readinessResult: null,
    readinessLoading: false,
    handleOpenHealth: async (_listing: ListingView) => {},
    handleModelPresetChange: async (_preset: string) => {},
  }
}

export function GpuCompareDialog({
  open,
  comparedListings,
  displayCurrency,
  onClose,
  onClearAll,
  onRemove,
  onDeploy,
}: {
  open: boolean
  comparedListings: ListingView[]
  displayCurrency: CurrencyCode
  onClose: () => void
  onClearAll: () => void
  onRemove: (id: string) => void
  onDeploy: (listing: ListingView) => void
}) {
  return (
    <Dialog
      open={open}
      title="GPU Hardware Comparison"
      description="Side-by-side hardware comparison across Indian Tier-IV datacenters."
      onClose={onClose}
      footer={
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', width: '100%' }}>
          <Button variant="secondary" onClick={onClearAll}>
            Clear all
          </Button>
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        </div>
      }
    >
      {comparedListings.length === 0 ? (
        <p style={{ textAlign: 'center', padding: '24px 0', color: 'var(--cx-text-3)' }}>
          No GPU models selected for comparison. Click "Compare" on any GPU card to add it here.
        </p>
      ) : (
        <div className="cx-compare-modal-grid">
          {comparedListings.map((gpu) => (
            <div className="cx-compare-card" key={gpu.id}>
              <h4>{gpu.gpuModel}</h4>
              <div className="cx-compare-row">
                <span>Datacenter</span>
                <strong>{gpu.region || 'Indian Tier-IV'}</strong>
              </div>
              <div className="cx-compare-row">
                <span>VRAM</span>
                <strong>{gpu.vram || 'N/A'}</strong>
              </div>
              <div className="cx-compare-row">
                <span>Hourly Rate</span>
                <strong>{formatGpuHourlyPrice(gpu.hourlyPrice, gpu.currency, displayCurrency)}</strong>
              </div>
              <div className="cx-compare-row">
                <span>Status</span>
                <strong>{gpu.status}</strong>
              </div>
              <div className="cx-compare-row">
                <span>Available Units</span>
                <strong>{gpu.quantity !== null ? `${gpu.quantity} GPUs` : 'N/A'}</strong>
              </div>
              {gpu.architecture ? (
                <div className="cx-compare-row">
                  <span>Architecture</span>
                  <strong>{gpu.architecture}</strong>
                </div>
              ) : null}
              {gpu.bandwidth ? (
                <div className="cx-compare-row">
                  <span>Bandwidth</span>
                  <strong>{gpu.bandwidth}</strong>
                </div>
              ) : null}
              <div style={{ marginTop: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    onClose()
                    onDeploy(gpu)
                  }}
                >
                  Select & Deploy →
                </Button>
                <Button variant="ghost" size="sm" onClick={() => onRemove(gpu.id)}>
                  Remove
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </Dialog>
  )
}

export function GpuHealthDialog(_props: {
  open: boolean
  selectedHealthGpu: ListingView | null
  healthReport: unknown
  healthLoading: boolean
  selectedModelPreset: string
  readinessResult: unknown
  readinessLoading: boolean
  onClose: () => void
  onSelectModelPreset: (preset: string) => void
  onDeploy: (listing: ListingView) => void
}) {
  return null
}
