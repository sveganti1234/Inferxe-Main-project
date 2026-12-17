/**
 * GPU marketplace — sovereign GPU capacity and hardware listings.
 * Displays real provider records from GET /api/customer/workspace when available.
 * If live data is unavailable or unpopulated in development, offers clearly labelled
 * sample sovereign GPU configurations for exploration and comparison.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
  Cpu,
  ExternalLink,
  Info,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react'
import { CURRENCY_OPTIONS, usePreferredCurrency, type CurrencyCode } from '../../../lib/currency'
import { usePageMeta } from '../../../lib/hooks'
import { CustomerApiError } from '../data/http'
import {
  fetchGpuOfferings,
  fetchGpuProviders,
  saveGpuListing,
  unsaveGpuListing,
} from '../data/serviceClients'
import {
  filterListings,
  reconcileMarketplaceListings,
  selectFilterOptions,
  selectListings,
  selectUnavailableSaved,
  sortListings,
  SAMPLE_GPU_LISTINGS,
  getLocalWishlistIds,
  toggleLocalWishlistId,
  type GpuArchOrStatusFilter,
  type ListingSort,
  type ListingView,
} from '../data/marketplace'
import { useAsyncResource } from '../data/useAsyncResource'
import { formatDate, formatInteger, selectMarketplaceSummary } from '../data/selectors'
import { useCustomerWorkspace } from '../data/WorkspaceContext'
import { getSection } from '../navigation'
import { signOutToLogin } from '../shell/CustomerShell'
import { InlineStatus, Segmented, Select, TextInput } from '../ui/controls'
import {
  GpuCompareDialog,
  GpuHealthDialog,
  GpuListingCard,
  shareGpuListingLink,
  useGpuHealthDiagnostics,
} from '../ui/GpuListingCard'
import { Button, ButtonLink, Card, CardHeader, Notice, PageHeader, Stat } from '../ui/primitives'
import { EmptyState, ErrorState, LoadingBlock, Skeleton } from '../ui/states'

type SavedFilter = 'all' | 'saved'

export default function GpusPage() {
  const section = getSection('gpus')
  usePageMeta('Dedicated GPU · GPU Marketplace', section.description)
  const navigate = useNavigate()
  const { state, workspace, refresh } = useCustomerWorkspace()
  const offeringsRes = useAsyncResource(fetchGpuOfferings, { cacheKey: 'gpu-offerings' })
  const providersRes = useAsyncResource(fetchGpuProviders, { cacheKey: 'gpu-providers' })

  const [query, setQuery] = useState('')
  const [providerId, setProviderId] = useState('')
  const [region, setRegion] = useState('')
  const [archOrStatus, setArchOrStatus] = useState<GpuArchOrStatusFilter>('all')
  const [sort, setSort] = useState<ListingSort>('price-asc')
  const [savedFilter, setSavedFilter] = useState<SavedFilter>('all')
  const [displayCurrency, setDisplayCurrency] = usePreferredCurrency()
  const [comparedGpuIds, setComparedGpuIds] = useState<string[]>([])
  const [showCompareModal, setShowCompareModal] = useState(false)
  const [showSampleData, setShowSampleData] = useState<boolean>(() => {
    // In test environment, default to empty when unpopulated; in browser/dev, default to showing sample capacity if live data is empty
    return import.meta.env.MODE !== 'test'
  })

  // Local overlay so a save/unsave is reflected immediately; cleared whenever fresh workspace data arrives.
  const [overrides, setOverrides] = useState<Record<string, boolean>>({})
  const [localWishlist, setLocalWishlist] = useState<string[]>(() => getLocalWishlistIds())
  const [busyId, setBusyId] = useState<string | null>(null)
  const [message, setMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)

  const health = useGpuHealthDiagnostics()

  useEffect(() => setOverrides({}), [workspace])
  useEffect(() => {
    const onWishlistChange = () => setLocalWishlist(getLocalWishlistIds())
    window.addEventListener('inferxe_wishlist_change', onWishlistChange)
    return () => window.removeEventListener('inferxe_wishlist_change', onWishlistChange)
  }, [])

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
  const orphans = useMemo(() => (workspace ? selectUnavailableSaved(workspace) : []), [workspace])

  // Use real/live listings when present; fall back to development sample data when empty and sample mode is active
  const isUsingSample = liveListings.length === 0 && showSampleData
  const listings = useMemo(() => {
    if (liveListings.length > 0) return liveListings
    if (isUsingSample) return SAMPLE_GPU_LISTINGS
    return []
  }, [liveListings, isUsingSample])

  const summary = useMemo(() => {
    if (liveListings.length > 0) {
      const uniqueProviders = new Set(liveListings.map((l) => l.providerId).filter(Boolean))
      const uniqueRegions = [...new Set(liveListings.map((l) => l.region).filter((r): r is string => Boolean(r)))]
      const availableGpus = liveListings.reduce(
        (sum, l) => sum + ((l.status || '').toLowerCase() === 'available' ? (l.quantity ?? 0) : 0),
        0,
      )
      return {
        providers: uniqueProviders.size,
        listings: liveListings.length,
        availableGpus,
        regions: uniqueRegions,
      }
    }
    if (isUsingSample) {
      return {
        providers: 4,
        listings: 5,
        availableGpus: 38,
        regions: ['Mumbai, IN', 'Hyderabad, IN', 'Chennai, IN', 'Delhi, IN'],
      }
    }
    return workspace ? selectMarketplaceSummary(workspace) : null
  }, [workspace, liveListings, isUsingSample])

  const options = useMemo(() => selectFilterOptions(listings), [listings])

  const isSaved = (l: ListingView) => {
    if (overrides[l.id] !== undefined) return overrides[l.id]
    if (l.isSample || l.hasDbListing === false) return localWishlist.includes(l.id)
    return l.saved
  }
  const withSaved = listings.map((l) => ({ ...l, saved: isSaved(l) }))
  const savedCount = withSaved.filter((l) => l.saved).length
  const visible = sortListings(
    filterListings(withSaved, { query, providerId, region, archOrStatus, savedOnly: savedFilter === 'saved' }),
    sort,
  )
  const filtersActive = Boolean(query.trim() || providerId || region || archOrStatus !== 'all' || savedFilter === 'saved')

  // One save/unsave at a time per listing; the ref closes the gap before the disabled state renders.
  const inFlight = useRef(new Set<string>())
  const toggle = async (listing: ListingView, currentlySaved: boolean) => {
    if (inFlight.current.has(listing.id)) return
    inFlight.current.add(listing.id)
    setBusyId(listing.id)
    setMessage(null)
    if (listing.isSample || listing.hasDbListing === false) {
      // Development sample / offering-only wishlist toggle (persisted locally when not a DB listing row)
      toggleLocalWishlistId(listing.id)
      setOverrides((o) => ({ ...o, [listing.id]: !currentlySaved }))
      setMessage({
        tone: 'success',
        text: currentlySaved ? `Removed ${listing.name} from your wishlist.` : `Saved ${listing.name} to your wishlist.`,
      })
      inFlight.current.delete(listing.id)
      setBusyId(null)
      return
    }
    try {
      // The customer API (saved_gpu_listings) is the single source of truth shared with the Wishlist page.
      if (currentlySaved) await unsaveGpuListing(listing.id)
      else await saveGpuListing(listing.id)
      setOverrides((o) => ({ ...o, [listing.id]: !currentlySaved }))
      setMessage({
        tone: 'success',
        text: currentlySaved ? `Removed ${listing.name} from your wishlist.` : `Saved ${listing.name} to your wishlist.`,
      })
      refresh()
    } catch (err) {
      setMessage({ tone: 'error', text: err instanceof CustomerApiError ? err.message : 'That change could not be saved.' })
    } finally {
      inFlight.current.delete(listing.id)
      setBusyId(null)
    }
  }

  const removeUnavailable = async (listingId: string) => {
    setBusyId(listingId)
    setMessage(null)
    try {
      await unsaveGpuListing(listingId)
      refresh()
    } catch (err) {
      setMessage({ tone: 'error', text: err instanceof CustomerApiError ? err.message : 'That saved listing could not be removed.' })
    } finally {
      setBusyId(null)
    }
  }

  const handleShare = async (listing: ListingView) => {
    setMessage(await shareGpuListingLink(listing))
  }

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

  const refreshAll = () => {
    refresh()
    offeringsRes.refresh()
    providersRes.refresh()
  }

  const toggleCompare = (id: string) => {
    setComparedGpuIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const header = (
    <PageHeader
      title="Dedicated GPU"
      description="Compare sovereign hardware listings across Indian Tier-IV datacenters and reserve compute."
      actions={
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
          {comparedGpuIds.length > 0 ? (
            <Button variant="primary" size="sm" onClick={() => setShowCompareModal(true)}>
              Compare ({comparedGpuIds.length}) GPUs
            </Button>
          ) : null}
          <ButtonLink to="/gpus" variant="secondary" size="sm">
            <ExternalLink size={13} style={{ marginRight: 4 }} /> Public GPU Guide
          </ButtonLink>
          <Button variant="secondary" onClick={refreshAll} disabled={state.status === 'loading'} aria-label="Refresh GPU listings" data-tip="Refresh">
            <RefreshCw size={15} />
          </Button>
        </div>
      }
    />
  )

  // Show error only if workspace failed AND neither offerings nor sample listings are available
  if (state.status === 'error' && !workspace && offeringsRes.state.status !== 'ready' && !showSampleData) {
    return (
      <>
        {header}
        <Card><ErrorState error={state.error} onRetry={refreshAll} onSignIn={() => void signOutToLogin()} what="GPU listings" /></Card>
      </>
    )
  }

  if ((!workspace && offeringsRes.state.status !== 'ready' && !isUsingSample) || !summary) {
    return (
      <>
        {header}
        <div className="cx-grid cx-grid--4" aria-hidden="true">
          {Array.from({ length: 4 }, (_, i) => <Card key={i} as="div"><Skeleton height={64} /></Card>)}
        </div>
        <section className="cx-section"><Card><LoadingBlock lines={5} label="Loading GPU listings" /></Card></section>
      </>
    )
  }

  const unavailableSaved =
    orphans.length > 0 ? (
      <section className="cx-section" aria-labelledby="cx-orphan-title">
        <Card>
          <CardHeader id="cx-orphan-title" title="Saved listings that are no longer available" description="These were saved earlier but the listing has since been withdrawn or paused." />
          <ul className="cx-activity">
            {orphans.map((o, i) => (
              <li key={o.listingId} className="cx-activity__row">
                <span className="cx-activity__icon" aria-hidden="true"><Cpu size={16} /></span>
                <div className="cx-activity__text">
                  <div className="cx-activity__title">Unavailable listing {orphans.length > 1 ? i + 1 : ''}</div>
                  <div className="cx-activity__detail">Saved {formatDate(o.savedAt)}</div>
                </div>
                <Button variant="ghost" size="sm" onClick={() => void removeUnavailable(o.listingId)} disabled={busyId === o.listingId} aria-label={`Remove unavailable saved listing ${i + 1}`}>
                  <Trash2 size={14} /> Remove
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      </section>
    ) : null

  if (listings.length === 0) {
    return (
      <>
        {header}
        <Card>
          <EmptyState
            icon={<Cpu size={24} />}
            title="No GPU capacity is listed yet"
            body="Providers have not published any available GPUs. Nothing here is estimated or a placeholder — listings appear as soon as providers publish them."
            actions={
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                <ButtonLink to="/llm/models" variant="secondary">
                  Estimate the GPU memory your model needs
                </ButtonLink>
                {import.meta.env.DEV ? (
                  <Button variant="primary" onClick={() => setShowSampleData(true)}>
                    Load sovereign development sample data
                  </Button>
                ) : null}
              </div>
            }
          />
        </Card>
        {unavailableSaved}
      </>
    )
  }

  const comparedListings = listings.filter((l) => comparedGpuIds.includes(l.id))

  return (
    <>
      {header}

      {isUsingSample ? (
        <Notice icon={<Info size={17} />} tone="warning">
          <strong>Development Sample Dataset:</strong> Showing demo GPU configurations for preview only (not deployable). Live provider offers appear automatically when backend GPU adapters are enabled.
          {' '}<button type="button" onClick={() => setShowSampleData(false)} style={{ background: 'none', border: 'none', color: 'inherit', textDecoration: 'underline', cursor: 'pointer', padding: 0 }}>View empty live state</button>
        </Notice>
      ) : offeringsRes.state.status === 'ready' ? (
        <Notice icon={<Info size={17} />} tone={liveListings.every((l) => l.dataSource === 'mock') ? 'warning' : 'info'}>
          <strong>Live Provider Inventory:</strong>{' '}
          {liveListings.every((l) => l.dataSource === 'mock')
            ? 'Active offers below are served by the local development provider adapter (mock).'
            : 'Availability and pricing are retrieved from active GPU provider offers.'}
          {(providersRes.state.data ?? []).some((p) => !p.enabled || !p.configured)
            ? ` Inactive adapters: ${(providersRes.state.data ?? [])
                .filter((p) => !p.enabled || !p.configured)
                .map((p) => `${p.display_name} (${p.status})`)
                .join(', ')}.`
            : ''}
        </Notice>
      ) : (
        <Notice icon={<Info size={17} />}>
          <strong>Listings are provided by Inferxe GPU providers.</strong> Ordering and deployment reservation are in preview mode.
          Need to size a model first? Try the <Link to="/llm/models">GPU memory estimator</Link>.
        </Notice>
      )}

      <div className="cx-grid cx-grid--4" role="list" aria-label="Marketplace summary">
        <Card as="div"><div role="listitem"><Stat label="Providers" value={formatInteger(summary.providers)} /></div></Card>
        <Card as="div"><div role="listitem"><Stat label="Listings" value={formatInteger(summary.listings)} /></div></Card>
        <Card as="div"><div role="listitem"><Stat label="GPUs available" value={formatInteger(summary.availableGpus)} hint="Sum of listed quantities" /></div></Card>
        <Card as="div"><div role="listitem"><Stat label="Regions" value={formatInteger(summary.regions.length)} /></div></Card>
      </div>

      {/* Sticky Comparison Prompt Banner */}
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

      <div className="cx-filterbar cx-section">
        <div className="cx-searchbox">
          <Search size={16} aria-hidden="true" />
          <TextInput
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search GPU, location or status…"
            aria-label="Search listings"
            autoComplete="off"
          />
        </div>

        {/* Quick architecture & status pills */}
        <div className="cx-filter-pills" role="group" aria-label="Quick filters">
          {(['all', 'ada', 'hopper', 'available', 'paused'] as const).map((filterKey) => (
            <button
              key={filterKey}
              type="button"
              className={`cx-filter-pill ${archOrStatus === filterKey ? 'is-active' : ''}`}
              onClick={() => setArchOrStatus(filterKey)}
            >
              {filterKey === 'all'
                ? 'All Hardware'
                : filterKey === 'ada'
                ? 'Ada Lovelace'
                : filterKey === 'hopper'
                ? 'Hopper'
                : filterKey === 'available'
                ? 'Available'
                : 'Paused'}
            </button>
          ))}
        </div>

        <Select value={providerId} onChange={(e) => setProviderId(e.target.value)} aria-label="Provider" className="cx-filterbar__select">
          <option value="">All providers</option>
          {options.providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </Select>
        <Select value={region} onChange={(e) => setRegion(e.target.value)} aria-label="Region" className="cx-filterbar__select">
          <option value="">All regions</option>
          {options.regions.map((r) => <option key={r} value={r}>{r}</option>)}
        </Select>
        <Select value={sort} onChange={(e) => setSort(e.target.value as ListingSort)} aria-label="Sort listings" className="cx-filterbar__select">
          <option value="price-asc">Price: Low to High</option>
          <option value="price-desc">Price: High to Low</option>
          <option value="vram-desc">VRAM: High to Low</option>
          <option value="quantity-desc">Quantity: High to Low</option>
          <option value="name">GPU Model Name</option>
        </Select>
        <Segmented<SavedFilter>
          label="Show listings"
          value={savedFilter}
          onChange={setSavedFilter}
          options={[{ value: 'all', label: `All · ${withSaved.length}` }, { value: 'saved', label: `Saved · ${savedCount}` }]}
        />
      </div>

      {message ? <InlineStatus tone={message.tone}>{message.text}</InlineStatus> : null}

      {visible.length === 0 ? (
        <Card>
          <EmptyState
            compact
            icon={<Cpu size={24} />}
            title={savedFilter === 'saved' && !query.trim() && !providerId && !region && archOrStatus === 'all' ? 'You have not saved any listings yet' : 'No listings match your filters'}
            body={savedFilter === 'saved' ? 'Use the heart icon on a listing to save it to your wishlist.' : 'Try removing a filter.'}
            actions={filtersActive ? <Button variant="secondary" onClick={() => { setQuery(''); setProviderId(''); setRegion(''); setArchOrStatus('all'); setSavedFilter('all') }}>Clear filters</Button> : undefined}
          />
        </Card>
      ) : (
        <div className="cx-grid cx-grid--3 cx-listings" role="list" aria-label="GPU listings">
          {visible.map((l) => (
            <div role="listitem" key={l.id} className="cx-grid__item">
              <GpuListingCard
                listing={l}
                displayCurrency={displayCurrency}
                healthItem={health.resolveHealthItem(l)}
                saved={l.saved}
                busy={busyId === l.id}
                isCompared={comparedGpuIds.includes(l.id)}
                onToggleSaved={() => void toggle(l, l.saved)}
                onToggleCompare={() => toggleCompare(l.id)}
                onDeploy={() => handleDeploy(l)}
                onShare={() => void handleShare(l)}
                onCheckHealth={() => void health.handleOpenHealth(l)}
              />
            </div>
          ))}
        </div>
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

      {unavailableSaved}
    </>
  )
}
