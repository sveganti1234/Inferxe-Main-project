/**
 * Saved Hardware Wishlist — Bookmarked GPU instances saved for instant comparison and deployment.
 *
 * Uses the exact same GpuListingCard, 3-column grid, health diagnostics, share, and comparison
 * modals as the GPU Marketplace so saved cards keep the exact same size, shape, and controls.
 *
 * Data source: the same customer workspace the GPU Marketplace uses. A real listing is in the wishlist
 * exactly when the customer API has a `saved_gpu_listings` row for it, so saving on the Marketplace and
 * removing here (or the reverse) stay in sync and persist per account. Browser-local favourites apply only
 * to the clearly labelled development sample listings shown while the live catalogue is empty.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowLeft, Heart } from 'lucide-react'
import { CURRENCY_OPTIONS, usePreferredCurrency, type CurrencyCode } from '../../../lib/currency'
import { usePageMeta } from '../../../lib/hooks'
import { CustomerApiError } from '../data/http'
import { fetchGpuOfferings, fetchGpuProviders, unsaveGpuListing } from '../data/serviceClients'
import { useAsyncResource } from '../data/useAsyncResource'
import {
  SAMPLE_GPU_LISTINGS,
  reconcileMarketplaceListings,
  selectListings,
  selectUnavailableSaved,
  getLocalWishlistIds,
  toggleLocalWishlistId,
  type ListingView,
} from '../data/marketplace'
import { formatDate } from '../data/selectors'
import { useCustomerWorkspace } from '../data/WorkspaceContext'
import { getSection } from '../navigation'
import { signOutToLogin } from '../shell/CustomerShell'
import { Select } from '../ui/controls'
import {
  GpuCompareDialog,
  GpuHealthDialog,
  GpuListingCard,
  shareGpuListingLink,
  useGpuHealthDiagnostics,
} from '../ui/GpuListingCard'
import { Button, ButtonLink, Card } from '../ui/primitives'
import { ErrorState, LoadingBlock } from '../ui/states'

export default function WishlistPage() {
  const section = getSection('wishlist')
  usePageMeta('Saved Hardware Wishlist · Inferxe', section.description)
  const navigate = useNavigate()
  const { state, workspace, refresh } = useCustomerWorkspace()

  const [displayCurrency, setDisplayCurrency] = usePreferredCurrency()
  const [localWishlist, setLocalWishlist] = useState<string[]>(() => getLocalWishlistIds())
  // Listings removed in this view, hidden until the refreshed workspace confirms the removal.
  const [removed, setRemoved] = useState<Set<string>>(() => new Set())
  const [busyId, setBusyId] = useState<string | null>(null)
  const [message, setMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)
  const [comparedGpuIds, setComparedGpuIds] = useState<string[]>([])
  const [showCompareModal, setShowCompareModal] = useState(false)
  const inFlight = useRef(new Set<string>())

  const health = useGpuHealthDiagnostics()
  const offeringsRes = useAsyncResource(fetchGpuOfferings, { cacheKey: 'gpu-offerings' })
  const providersRes = useAsyncResource(fetchGpuProviders, { cacheKey: 'gpu-providers' })

  useEffect(() => {
    const onWishlistChange = () => setLocalWishlist(getLocalWishlistIds())
    window.addEventListener('inferxe_wishlist_change', onWishlistChange)
    return () => window.removeEventListener('inferxe_wishlist_change', onWishlistChange)
  }, [])
  useEffect(() => setRemoved(new Set()), [workspace])

  const dbListings = useMemo(() => (workspace ? selectListings(workspace) : []), [workspace])
  const liveListings = useMemo(() => {
    if (offeringsRes.state.status === 'ready') {
      return reconcileMarketplaceListings(
        dbListings,
        offeringsRes.state.data,
        providersRes.state.data ?? [],
        localWishlist,
      )
    }
    return dbListings
  }, [dbListings, offeringsRes.state.status, offeringsRes.state.data, providersRes.state.data, localWishlist])
  const isUsingSample = Boolean(workspace) && liveListings.length === 0

  const wishlistListings = useMemo(() => {
    if (isUsingSample) return SAMPLE_GPU_LISTINGS.filter((l) => localWishlist.includes(l.id))
    return liveListings.filter((l) => l.saved && !removed.has(l.id))
  }, [isUsingSample, liveListings, localWishlist, removed])

  // Saved earlier, but the listing has since been withdrawn or paused: it can only be removed.
  const unavailable = useMemo(
    () => (workspace ? selectUnavailableSaved(workspace).filter((o) => !removed.has(o.listingId)) : []),
    [workspace, removed],
  )

  const removeById = async (id: string, name: string, isSample: boolean) => {
    if (inFlight.current.has(id)) return
    inFlight.current.add(id)
    setBusyId(id)
    setMessage(null)
    try {
      if (isSample) {
        toggleLocalWishlistId(id)
        setLocalWishlist(getLocalWishlistIds())
      } else {
        await unsaveGpuListing(id)
        setRemoved((prev) => new Set(prev).add(id))
        refresh()
      }
      setComparedGpuIds((prev) => prev.filter((x) => x !== id))
      setMessage({ tone: 'success', text: `Removed ${name} from your wishlist.` })
    } catch (err) {
      setMessage({
        tone: 'error',
        text: err instanceof CustomerApiError ? err.message : 'Could not remove from wishlist.',
      })
    } finally {
      inFlight.current.delete(id)
      setBusyId(null)
    }
  }

  const handleRemove = (listing: ListingView) =>
    removeById(listing.id, listing.name, Boolean(listing.isSample || listing.hasDbListing === false))

  const handleDeploy = (listing: ListingView) => {
    if (listing.isSample || listing.deployDisabled) return
    const params = new URLSearchParams({ gpu: listing.gpuModel })
    if (listing.offerId) params.set('offer_id', listing.offerId)
    if (listing.gpuId) params.set('gpu_id', listing.gpuId)
    if (listing.providerId) params.set('provider', listing.providerId)
    if (listing.region) params.set('region', listing.region)
    const vramMatch = (listing.vram ?? '').match(/\d+/)
    if (vramMatch) params.set('vram_gb', vramMatch[0])
    if (listing.id) params.set('listing_id', listing.id)
    navigate(`/dashboard/app/deployments?${params.toString()}`)
  }

  const handleShare = async (listing: ListingView) => {
    setMessage(await shareGpuListingLink(listing))
  }

  const toggleCompare = (id: string) => {
    setComparedGpuIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const comparedListings = wishlistListings.filter((l) => comparedGpuIds.includes(l.id))
  const isEmpty = wishlistListings.length === 0 && unavailable.length === 0

  return (
    <div className="cx-wishlist-page">
      {/* ── Breadcrumb ── */}
      <div className="cx-page-breadcrumb">
        <span>Customer Portal</span>
        <span className="cx-page-breadcrumb__sep">/</span>
        <span className="cx-page-breadcrumb__curr">Saved Hardware Wishlist</span>
      </div>

      {/* ── Page Header ── */}
      <div className="cx-page-header">
        <div className="cx-page-header__main">
          <h1>Saved Hardware Wishlist</h1>
          <p className="cx-page-header__desc">Review your bookmarked GPU listings for quick deployment.</p>
        </div>
        <div className="cx-page-header__actions">
          <ButtonLink to="/dashboard/app" variant="ghost" size="sm">
            <ArrowLeft size={15} /> Back to overview
          </ButtonLink>
        </div>
      </div>

      {/* ── Section Toolbar ── */}
      <div className="cx-section-toolbar cx-wishlist-toolbar">
        <div>
          <h2>Saved Hardware Wishlist</h2>
          <p>Bookmarked GPU instances saved for instant comparison and deployment.</p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <Select
            aria-label="Currency"
            value={displayCurrency}
            onChange={(e) => setDisplayCurrency(e.target.value as CurrencyCode)}
            style={{ width: 'auto', minWidth: 112 }}
          >
            {CURRENCY_OPTIONS.map((c) => (
              <option key={c.code} value={c.code}>
                {c.code} ({c.symbol})
              </option>
            ))}
          </Select>
          <ButtonLink to="/dashboard/app/gpus" variant="primary" size="sm" className="cx-browse-mkt-btn">
            Browse Marketplace
          </ButtonLink>
        </div>
      </div>

      {message && (
        <div className={`cx-alert cx-alert--${message.tone}`} role={message.tone === 'error' ? 'alert' : 'status'}>
          <span>{message.text}</span>
        </div>
      )}

      {comparedGpuIds.length > 0 ? (
        <div className="cx-compare-banner">
          <span className="cx-compare-banner__text">
            Selected <strong>{comparedGpuIds.length}</strong> GPU models for side-by-side comparison.
          </span>
          <div className="cx-compare-banner__actions">
            <Button variant="secondary" size="sm" onClick={() => setComparedGpuIds([])}>
              Clear
            </Button>
            <Button variant="primary" size="sm" onClick={() => setShowCompareModal(true)}>
              View Comparison
            </Button>
          </div>
        </div>
      ) : null}

      {/* ── Wishlist Content ── */}
      {state.status === 'error' && !workspace ? (
        <Card>
          <ErrorState error={state.error} onRetry={refresh} onSignIn={() => void signOutToLogin()} what="your wishlist" />
        </Card>
      ) : !workspace ? (
        <LoadingBlock lines={3} label="Loading wishlist..." />
      ) : isEmpty ? (
        <Card className="cx-wishlist-empty-card">
          <div className="cx-wishlist-empty">
            <div className="cx-wishlist-empty-icon" aria-hidden="true">
              <Heart size={28} />
            </div>
            <h3>Your Wishlist is Empty</h3>
            <p>Browse the GPU Marketplace and click the heart icon on any instance card to bookmark it.</p>
            <ButtonLink to="/dashboard/app/gpus" variant="primary" size="sm">
              Explore GPU Marketplace
            </ButtonLink>
          </div>
        </Card>
      ) : (
        <>
          {wishlistListings.length > 0 ? (
            <div className="cx-grid cx-grid--3 cx-listings" role="list" aria-label="Bookmarked GPU instances">
              {wishlistListings.map((item) => (
                <div role="listitem" key={item.id} className="cx-grid__item">
                  <GpuListingCard
                    listing={item}
                    displayCurrency={displayCurrency}
                    healthItem={health.resolveHealthItem(item)}
                    saved={true}
                    busy={busyId === item.id}
                    isCompared={comparedGpuIds.includes(item.id)}
                    onToggleSaved={() => void handleRemove(item)}
                    onToggleCompare={() => toggleCompare(item.id)}
                    onDeploy={() => handleDeploy(item)}
                    onShare={() => void handleShare(item)}
                    onCheckHealth={() => void health.handleOpenHealth(item)}
                  />
                </div>
              ))}
            </div>
          ) : null}

          {unavailable.length > 0 ? (
            <Card className="cx-wishlist-unavailable" aria-label="Saved listings that are no longer available">
              <h3 className="cx-wishlist-unavailable__title">No longer available</h3>
              <p className="cx-wishlist-unavailable__desc">
                These were saved earlier, but the listing has since been withdrawn or paused.
              </p>
              <ul className="cx-wishlist-unavailable__list">
                {unavailable.map((o, i) => (
                  <li key={o.listingId}>
                    <span>
                      Saved listing {i + 1}
                      {o.savedAt ? <small> · saved {formatDate(o.savedAt)}</small> : null}
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void removeById(o.listingId, `saved listing ${i + 1}`, false)}
                      disabled={busyId === o.listingId}
                      aria-label={`Remove unavailable saved listing ${i + 1}`}
                    >
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}
        </>
      )}

      <GpuCompareDialog
        open={showCompareModal}
        comparedListings={comparedListings}
        displayCurrency={displayCurrency}
        onClose={() => setShowCompareModal(false)}
        onClearAll={() => {
          setComparedGpuIds([])
          setShowCompareModal(false)
        }}
        onRemove={toggleCompare}
        onDeploy={handleDeploy}
      />

      <GpuHealthDialog
        open={health.showHealthModal}
        selectedHealthGpu={health.selectedHealthGpu}
        healthReport={health.healthReport}
        healthLoading={health.healthLoading}
        selectedModelPreset={health.selectedModelPreset}
        readinessResult={health.readinessResult}
        readinessLoading={health.readinessLoading}
        onClose={() => health.setShowHealthModal(false)}
        onSelectModelPreset={(preset) => void health.handleModelPresetChange(preset)}
        onDeploy={handleDeploy}
      />
    </div>
  )
}
