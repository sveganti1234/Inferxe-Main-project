/**
 * Saved Hardware Wishlist — Bookmarked GPU instances saved for instant comparison and deployment.
 * Restored in accordance with customer portal reference design (image12.png).
 *
 * Data source: the same customer workspace the GPU Marketplace uses. A real listing is in the wishlist
 * exactly when the customer API has a `saved_gpu_listings` row for it, so saving on the Marketplace and
 * removing here (or the reverse) stay in sync and persist per account. Browser-local favourites apply only
 * to the clearly labelled development sample listings shown while the live catalogue is empty.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowLeft, Cpu, Heart } from 'lucide-react'
import { usePageMeta } from '../../../lib/hooks'
import { CustomerApiError } from '../data/http'
import { unsaveGpuListing } from '../data/serviceClients'
import {
  SAMPLE_GPU_LISTINGS,
  selectListings,
  selectUnavailableSaved,
  getLocalWishlistIds,
  toggleLocalWishlistId,
  type ListingView,
} from '../data/marketplace'
import { formatCurrency, formatDate } from '../data/selectors'
import { useCustomerWorkspace } from '../data/WorkspaceContext'
import { getSection } from '../navigation'
import { signOutToLogin } from '../shell/CustomerShell'
import { Button, ButtonLink, Card, StatusPill, type PillTone } from '../ui/primitives'
import { ErrorState, LoadingBlock } from '../ui/states'

function availabilityTone(status: string | null | undefined): PillTone {
  const s = (status ?? '').toLowerCase()
  if (s === 'available') return 'success'
  if (s === 'maintenance') return 'warning'
  return 'neutral'
}

export default function WishlistPage() {
  const section = getSection('wishlist')
  usePageMeta('Saved Hardware Wishlist · Inferxe', section.description)
  const navigate = useNavigate()
  const { state, workspace, refresh } = useCustomerWorkspace()

  const [localWishlist, setLocalWishlist] = useState<string[]>(() => getLocalWishlistIds())
  // Listings removed in this view, hidden until the refreshed workspace confirms the removal.
  const [removed, setRemoved] = useState<Set<string>>(() => new Set())
  const [busyId, setBusyId] = useState<string | null>(null)
  const [message, setMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)
  const inFlight = useRef(new Set<string>())

  useEffect(() => {
    const onWishlistChange = () => setLocalWishlist(getLocalWishlistIds())
    window.addEventListener('inferxe_wishlist_change', onWishlistChange)
    return () => window.removeEventListener('inferxe_wishlist_change', onWishlistChange)
  }, [])
  useEffect(() => setRemoved(new Set()), [workspace])

  const liveListings = useMemo(() => (workspace ? selectListings(workspace) : []), [workspace])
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

  const handleRemove = (listing: ListingView) => removeById(listing.id, listing.name, Boolean(listing.isSample))

  const handleDeploy = (listing: ListingView) => {
    navigate(`/dashboard/app/deployments?gpu=${encodeURIComponent(listing.gpuModel)}`)
  }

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
        <ButtonLink to="/dashboard/app/gpus" variant="primary" size="sm" className="cx-browse-mkt-btn">
          Browse Marketplace
        </ButtonLink>
      </div>

      {message && (
        <div className={`cx-alert cx-alert--${message.tone}`} role={message.tone === 'error' ? 'alert' : 'status'}>
          <span>{message.text}</span>
        </div>
      )}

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
            <div className="cx-wishlist-grid" role="list" aria-label="Bookmarked GPU instances">
              {wishlistListings.map((item) => (
                <div role="listitem" key={item.id} className="cx-wishlist-grid__item">
                <Card as="article" className="cx-wishlist-card" aria-label={item.name}>
                  {/* Card Top Row */}
                  <div className="cx-wishlist-card__top">
                    <span className="cx-wishlist-icon-box" aria-hidden="true">
                      <Cpu size={20} />
                    </span>
                    <div className="cx-wishlist-card__top-actions">
                      <StatusPill tone={availabilityTone(item.status)}>{item.status}</StatusPill>
                      <button
                        type="button"
                        className="cx-wishlist-heart-btn"
                        onClick={() => void handleRemove(item)}
                        disabled={busyId === item.id}
                        aria-busy={busyId === item.id || undefined}
                        title="Remove from Wishlist"
                        aria-label={`Remove ${item.name} from Wishlist`}
                      >
                        <Heart size={14} fill="#ef4444" color="#ef4444" />
                      </button>
                    </div>
                  </div>

                  {/* Title & Hardware Info */}
                  <div className="cx-wishlist-card__body">
                    <h3 className="cx-wishlist-card__title">{item.name}</h3>
                    <p className="cx-wishlist-card__sub">
                      {[item.vram ? `${item.vram} VRAM` : null, item.region].filter(Boolean).join(' · ') || 'Specifications not listed'}
                    </p>
                    {item.providerName ? <p className="cx-wishlist-card__provider">{item.providerName}</p> : null}

                    {/* Specs Grid */}
                    <div className="cx-wishlist-specs">
                      <div className="cx-wishlist-spec-col">
                        <span className="cx-wishlist-spec-label">Inventory</span>
                        <strong className="cx-wishlist-spec-val">
                          {item.quantity !== null ? `${item.quantity} GPUs` : 'Allocated on demand'}
                        </strong>
                      </div>
                      <div className="cx-wishlist-spec-col">
                        <span className="cx-wishlist-spec-label">Hourly Rate</span>
                        <strong className="cx-wishlist-spec-val cx-wishlist-spec-val--price">
                          {item.hourlyPrice !== null && item.currency
                            ? `${formatCurrency(item.hourlyPrice, item.currency).replace(/\.00$/, '')}/hr`
                            : item.hourlyPrice !== null
                            ? `₹${item.hourlyPrice}/hr`
                            : '—'}
                        </strong>
                      </div>
                    </div>
                  </div>

                  {/* Action Buttons */}
                  <div className="cx-wishlist-card__actions">
                    <Button
                      variant="primary"
                      className="cx-wishlist-btn-deploy"
                      onClick={() => handleDeploy(item)}
                      aria-label={`Select and deploy ${item.name}`}
                    >
                      Select & Deploy →
                    </Button>
                    <Button
                      variant="secondary"
                      className="cx-wishlist-btn-remove"
                      onClick={() => void handleRemove(item)}
                      disabled={busyId === item.id}
                    >
                      {busyId === item.id ? 'Removing…' : 'Remove'}
                    </Button>
                  </div>
                </Card>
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
    </div>
  )
}
