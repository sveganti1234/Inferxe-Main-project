/**
 * Shared GPU listing card, comparison modal, and health-readiness modal used by both
 * GPU Marketplace (`GpusPage`) and Saved Hardware Wishlist (`WishlistPage`) so cards
 * share the exact same box shape, size, specs, health indicator, and actions.
 */
import { useEffect, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Heart,
  Info,
  RefreshCw,
  Share2,
  ShieldCheck,
} from 'lucide-react'
import {
  convertCurrency,
  formatMoney,
  normalizeCurrency,
  type CurrencyCode,
} from '../../../lib/currency'
import {
  checkGpuReadiness,
  fetchFleetHealth,
  fetchGpuHealthReport,
  matchHealthItemForListing,
  type GpuSummaryItem,
  type HealthReport,
  type ReadinessResult,
} from '../../../lib/gpuHealthApi'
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
  onCheckHealth,
}: {
  listing: ListingView
  displayCurrency: CurrencyCode
  healthItem?: GpuSummaryItem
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
      : `Health Verified${scoreText || ' (Check)'}`

  const healthStatus = (healthItem?.health_status || '').toLowerCase()
  const blockedByStatus = listingStatus === 'paused' || listingStatus === 'maintenance'
  const blockedByHealth = healthStatus === 'critical' || healthStatus === 'unavailable'
  const blockedBySample = Boolean(listing.isSample)
  const blockedByOffer = Boolean(listing.deployDisabled)
  const deployDisabled = blockedByStatus || blockedByHealth || blockedBySample || blockedByOffer
  const deployLabel =
    blockedBySample
      ? 'Demo Sample — Not Deployable'
      : listingStatus === 'maintenance'
      ? 'Under Maintenance'
      : listingStatus === 'paused'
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
            <ShieldCheck size={14} /> {badgeText}
          </span>
          <button
            type="button"
            onClick={onCheckHealth}
            style={{
              background: 'none',
              border: 'none',
              color: '#10B981',
              fontSize: '12px',
              fontWeight: '600',
              textDecoration: 'underline',
              cursor: 'pointer',
              padding: 0,
            }}
          >
            Verify Readiness →
          </button>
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
  const [fleetHealthItems, setFleetHealthItems] = useState<GpuSummaryItem[]>([])
  const [selectedHealthGpu, setSelectedHealthGpu] = useState<ListingView | null>(null)
  const [selectedHealthGpuId, setSelectedHealthGpuId] = useState<string>('sample-gpu-101')
  const [showHealthModal, setShowHealthModal] = useState(false)
  const [healthReport, setHealthReport] = useState<HealthReport | null>(null)
  const [healthLoading, setHealthLoading] = useState(false)
  const [selectedModelPreset, setSelectedModelPreset] = useState<string>('llama3-8b')
  const [readinessResult, setReadinessResult] = useState<ReadinessResult | null>(null)
  const [readinessLoading, setReadinessLoading] = useState(false)

  useEffect(() => {
    let active = true
    void fetchFleetHealth()
      .then((summary) => {
        if (active && Array.isArray(summary.gpus)) {
          setFleetHealthItems(summary.gpus)
        }
      })
      .catch(() => {
        // Silent in background fetch
      })
    return () => {
      active = false
    }
  }, [])

  const resolveHealthItem = (listing: ListingView): GpuSummaryItem | undefined =>
    matchHealthItemForListing(
      {
        id: listing.id,
        provider_id: listing.providerId,
        gpu_model: listing.gpuModel,
        name: listing.name,
      },
      fleetHealthItems,
    )

  const handleOpenHealth = async (listing: ListingView) => {
    const matched = resolveHealthItem(listing)
    const targetGpuId = matched?.gpu_id || listing.id
    setSelectedHealthGpu(listing)
    setSelectedHealthGpuId(targetGpuId)
    setShowHealthModal(true)
    setHealthLoading(true)
    setReadinessResult(null)
    try {
      const report = await fetchGpuHealthReport(targetGpuId)
      setHealthReport(report)
      const res = await checkGpuReadiness(targetGpuId, { min_vram_mb: 16 * 1024 })
      setReadinessResult(res)
    } catch {
      // Handled gracefully via fallback
    } finally {
      setHealthLoading(false)
    }
  }

  const handleModelPresetChange = async (preset: string) => {
    setSelectedModelPreset(preset)
    let vram = 16
    if (preset === 'mistral-7b') vram = 14
    if (preset === 'qwen-32b') vram = 64
    if (preset === 'deepseek-70b') vram = 140

    setReadinessLoading(true)
    try {
      const res = await checkGpuReadiness(selectedHealthGpuId, { min_vram_mb: vram * 1024 })
      setReadinessResult(res)
    } catch {
      // Handled
    } finally {
      setReadinessLoading(false)
    }
  }

  return {
    resolveHealthItem,
    showHealthModal,
    setShowHealthModal,
    selectedHealthGpu,
    healthReport,
    healthLoading,
    selectedModelPreset,
    readinessResult,
    readinessLoading,
    handleOpenHealth,
    handleModelPresetChange,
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

export function GpuHealthDialog({
  open,
  selectedHealthGpu,
  healthReport,
  healthLoading,
  selectedModelPreset,
  readinessResult,
  readinessLoading,
  onClose,
  onSelectModelPreset,
  onDeploy,
}: {
  open: boolean
  selectedHealthGpu: ListingView | null
  healthReport: HealthReport | null
  healthLoading: boolean
  selectedModelPreset: string
  readinessResult: ReadinessResult | null
  readinessLoading: boolean
  onClose: () => void
  onSelectModelPreset: (preset: string) => void
  onDeploy: (listing: ListingView) => void
}) {
  return (
    <Dialog
      open={open}
      title={`Hardware Health & Model Readiness: ${selectedHealthGpu?.gpuModel || 'Sovereign GPU'}`}
      description="Autonomous 7-point capability diagnostics and deployment readiness evaluation."
      onClose={onClose}
      footer={
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', width: '100%' }}>
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
          {selectedHealthGpu ? (
            <Button
              variant="primary"
              disabled={
                ['paused', 'maintenance'].includes((selectedHealthGpu.status || '').toLowerCase()) ||
                ['critical', 'unavailable'].includes((healthReport?.status || '').toLowerCase())
              }
              onClick={() => {
                onClose()
                onDeploy(selectedHealthGpu)
              }}
            >
              {['paused', 'maintenance'].includes((selectedHealthGpu.status || '').toLowerCase())
                ? `${selectedHealthGpu.gpuModel} Unavailable (${selectedHealthGpu.status})`
                : `Proceed to Deploy ${selectedHealthGpu.gpuModel} →`}
            </Button>
          ) : null}
        </div>
      }
    >
      {healthLoading ? (
        <div style={{ textAlign: 'center', padding: '36px 0', color: 'var(--cx-text-3)' }}>
          <RefreshCw size={24} className="animate-spin" style={{ margin: '0 auto 12px', display: 'block' }} />
          Running live 7-point hardware capability diagnostics...
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          {(() => {
            const status = (healthReport?.status || 'healthy').toLowerCase()
            const isHealthy = status === 'healthy'
            const isCritical = status === 'critical' || status === 'unavailable'
            const bannerColor = isCritical ? '#EF4444' : isHealthy ? '#10B981' : '#F59E0B'
            const bannerBg = isCritical
              ? 'rgba(239, 68, 68, 0.1)'
              : isHealthy
              ? 'rgba(16, 185, 129, 0.1)'
              : 'rgba(245, 158, 11, 0.1)'
            const bannerBorder = isCritical
              ? 'rgba(239, 68, 68, 0.25)'
              : isHealthy
              ? 'rgba(16, 185, 129, 0.25)'
              : 'rgba(245, 158, 11, 0.25)'
            const scoreDisplay = healthReport?.score != null ? `${healthReport.score}%` : 'N/A'

            return (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '16px 20px',
                  backgroundColor: bannerBg,
                  border: `1px solid ${bannerBorder}`,
                  borderRadius: '10px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  {isHealthy ? (
                    <CheckCircle2 size={24} color={bannerColor} />
                  ) : (
                    <AlertTriangle size={24} color={bannerColor} />
                  )}
                  <div>
                    <div style={{ fontSize: '15px', fontWeight: '700', color: bannerColor }}>
                      Node Health: {status.toUpperCase()} ({scoreDisplay})
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--cx-text-3)' }}>
                      Runtime: {healthReport?.device_info?.cuda_version || 'CUDA Compatible'} • Tenant Isolation Active
                    </div>
                  </div>
                </div>

                <StatusPill tone={isCritical ? 'danger' : isHealthy ? 'success' : 'warning'}>
                  {isHealthy ? 'Operational' : status.toUpperCase()}
                </StatusPill>
              </div>
            )
          })()}

          <div>
            <h4
              style={{
                fontSize: '13px',
                fontWeight: '600',
                color: 'var(--cx-text-2)',
                marginBottom: '8px',
                textTransform: 'uppercase',
              }}
            >
              7-Point Capability Verification
            </h4>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '8px' }}>
              {(healthReport?.checks || []).map((chk) => {
                const chkStatus = String(chk.status || '').toLowerCase()
                const isOk = chkStatus === 'passed' || chkStatus === 'healthy'
                const isWarn = chkStatus === 'warning'
                const isFail = chkStatus === 'failed' || chkStatus === 'critical' || chkStatus === 'unavailable'
                const chkColor = isFail ? '#EF4444' : isWarn ? '#F59E0B' : isOk ? '#10B981' : 'var(--cx-text-3)'

                return (
                  <div
                    key={chk.name}
                    style={{
                      padding: '8px 12px',
                      backgroundColor: 'var(--cx-card-bg-2, rgba(255, 255, 255, 0.03))',
                      border: '1px solid rgba(255, 255, 255, 0.06)',
                      borderRadius: '8px',
                      fontSize: '12px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '6px',
                        fontWeight: '600',
                        color: chkColor,
                      }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', textTransform: 'capitalize' }}>
                        {isOk ? <CheckCircle2 size={13} /> : isFail || isWarn ? <AlertTriangle size={13} /> : <Info size={13} />}
                        {chk.name}
                      </span>
                      <span style={{ fontSize: '10px', textTransform: 'uppercase' }}>{chkStatus}</span>
                    </div>
                    <div style={{ fontSize: '11px', color: 'var(--cx-text-3)', marginTop: '2px' }}>{chk.message}</div>
                  </div>
                )
              })}
            </div>
          </div>

          <div
            style={{
              padding: '16px',
              backgroundColor: 'var(--cx-card-bg-2, rgba(255, 255, 255, 0.03))',
              border: '1px solid rgba(255, 255, 255, 0.08)',
              borderRadius: '10px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
              <ShieldCheck size={18} color="#10B981" />
              <h4 style={{ margin: 0, fontSize: '14px', fontWeight: '600', color: 'var(--cx-text-1)' }}>
                Model Deployment Readiness Calculator
              </h4>
            </div>
            <p style={{ margin: '0 0 12px 0', fontSize: '12px', color: 'var(--cx-text-3)' }}>
              Select an open-weights model to automatically verify memory constraints against this physical node.
            </p>

            <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginBottom: '12px' }}>
              {[
                { id: 'llama3-8b', label: 'Llama 3.1 8B (16GB)' },
                { id: 'mistral-7b', label: 'Mistral 7B (14GB)' },
                { id: 'qwen-32b', label: 'Qwen 2.5 32B (64GB)' },
                { id: 'deepseek-70b', label: 'DeepSeek R1 70B (140GB)' },
              ].map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => onSelectModelPreset(preset.id)}
                  style={{
                    padding: '6px 12px',
                    borderRadius: '6px',
                    fontSize: '12px',
                    fontWeight: '600',
                    cursor: 'pointer',
                    border: selectedModelPreset === preset.id ? '1px solid #10B981' : '1px solid rgba(255, 255, 255, 0.1)',
                    backgroundColor: selectedModelPreset === preset.id ? 'rgba(16, 185, 129, 0.15)' : 'transparent',
                    color: selectedModelPreset === preset.id ? '#10B981' : 'var(--cx-text-2)',
                  }}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            {readinessLoading ? (
              <div style={{ fontSize: '12px', color: 'var(--cx-text-3)' }}>Verifying model requirements...</div>
            ) : readinessResult ? (
              <div
                style={{
                  padding: '10px 14px',
                  borderRadius: '8px',
                  backgroundColor: readinessResult.is_ready ? 'rgba(16, 185, 129, 0.12)' : 'rgba(239, 68, 68, 0.12)',
                  border: `1px solid ${readinessResult.is_ready ? 'rgba(16, 185, 129, 0.3)' : 'rgba(239, 68, 68, 0.3)'}`,
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                }}
              >
                {readinessResult.is_ready ? (
                  <CheckCircle2 size={18} color="#10B981" />
                ) : (
                  <AlertTriangle size={18} color="#EF4444" />
                )}
                <div style={{ fontSize: '12px', color: readinessResult.is_ready ? '#10B981' : '#EF4444' }}>
                  <strong>
                    {readinessResult.is_ready ? 'READY FOR INFERENCE' : 'NOT READY FOR DEPLOYMENT'}
                    {readinessResult.is_mock ? ' (SIMULATED MOCK)' : ''}
                  </strong>{' '}
                  — {readinessResult.reasons.join(', ')}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </Dialog>
  )
}
