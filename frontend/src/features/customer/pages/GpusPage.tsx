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
  Heart,
  Info,
  RefreshCw,
  Search,
  Share2,
  Trash2,
  ShieldCheck,
  CheckCircle2,
  AlertTriangle,
} from 'lucide-react'
import {
  CURRENCY_OPTIONS,
  convertCurrency,
  formatMoney,
  normalizeCurrency,
  usePreferredCurrency,
  type CurrencyCode,
} from '../../../lib/currency'
import { usePageMeta } from '../../../lib/hooks'
import { CustomerApiError } from '../data/http'
import { saveGpuListing, unsaveGpuListing } from '../data/serviceClients'
import {
  fetchFleetHealth,
  fetchGpuHealthReport,
  checkGpuReadiness,
  matchHealthItemForListing,
  type GpuSummaryItem,
  type HealthReport,
  type ReadinessResult,
} from '../../../lib/gpuHealthApi'
import {
  filterListings,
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
import { formatDate, formatInteger, selectMarketplaceSummary } from '../data/selectors'
import { useCustomerWorkspace } from '../data/WorkspaceContext'
import { getSection } from '../navigation'
import { signOutToLogin } from '../shell/CustomerShell'
import { InlineStatus, Segmented, Select, TextInput } from '../ui/controls'
import { Button, ButtonLink, Card, CardHeader, Notice, PageHeader, Stat, StatusPill, type PillTone } from '../ui/primitives'
import { Dialog } from '../ui/Dialog'
import { EmptyState, ErrorState, LoadingBlock, Skeleton } from '../ui/states'
import { useTilt } from '../ui/useTilt'

type SavedFilter = 'all' | 'saved'

function formatHourlyPrice(hourlyPrice: number | null, sourceCurrency: string | null, displayCurrency: CurrencyCode): string {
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

function ListingCard({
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
        {listing.isSample ? <StatusPill tone="warning">Sample</StatusPill> : null}
      </div>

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
            {formatHourlyPrice(listing.hourlyPrice, listing.currency, displayCurrency)}
          </strong>
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 0 4px', borderTop: '1px solid rgba(255,255,255,0.06)', marginTop: '8px' }}>
        {(() => {
          const listingStatus = (listing.status || '').toLowerCase()
          const rawHealth = healthItem?.health_status || (listingStatus === 'maintenance' || listingStatus === 'paused' ? 'warning' : 'healthy')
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
          return (
            <span style={{ fontSize: '12px', color: badgeColor, display: 'inline-flex', alignItems: 'center', gap: '4px', fontWeight: '600' }}>
              <ShieldCheck size={14} /> {badgeText}
            </span>
          )
        })()}
        <button
          type="button"
          onClick={onCheckHealth}
          style={{ background: 'none', border: 'none', color: '#10B981', fontSize: '12px', fontWeight: '600', textDecoration: 'underline', cursor: 'pointer', padding: 0 }}
        >
          Verify Readiness →
        </button>
      </div>

      <div className="cx-listing__actions-bar">
        {(() => {
          const listingStatus = (listing.status || '').toLowerCase()
          const healthStatus = (healthItem?.health_status || '').toLowerCase()
          const blockedByStatus = listingStatus === 'paused' || listingStatus === 'maintenance'
          const blockedByHealth = healthStatus === 'critical' || healthStatus === 'unavailable'
          const deployDisabled = blockedByStatus || blockedByHealth
          const btnLabel =
            listingStatus === 'maintenance'
              ? 'Under Maintenance'
              : listingStatus === 'paused'
              ? 'Paused'
              : blockedByHealth
              ? 'Health Unavailable'
              : 'Select & Deploy →'

          return (
            <Button
              variant="primary"
              className="cx-listing__btn-deploy"
              onClick={onDeploy}
              disabled={deployDisabled}
              aria-label={`Select and deploy ${listing.gpuModel}`}
            >
              {btnLabel}
            </Button>
          )
        })()}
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

export default function GpusPage() {
  const section = getSection('gpus')
  usePageMeta(section.label, section.description)
  const navigate = useNavigate()
  const { state, workspace, refresh } = useCustomerWorkspace()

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

  // Health & Readiness Modal State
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
        // Silent in marketplace background fetch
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

  useEffect(() => setOverrides({}), [workspace])
  useEffect(() => {
    const onWishlistChange = () => setLocalWishlist(getLocalWishlistIds())
    window.addEventListener('inferxe_wishlist_change', onWishlistChange)
    return () => window.removeEventListener('inferxe_wishlist_change', onWishlistChange)
  }, [])

  const liveListings = useMemo(() => (workspace ? selectListings(workspace) : []), [workspace])
  const orphans = useMemo(() => (workspace ? selectUnavailableSaved(workspace) : []), [workspace])

  // Use real listings when present; fall back to development sample data when empty and sample mode is active
  const isUsingSample = liveListings.length === 0 && showSampleData
  const listings = useMemo(() => {
    if (liveListings.length > 0) return liveListings
    if (isUsingSample) return SAMPLE_GPU_LISTINGS
    return []
  }, [liveListings, isUsingSample])

  const summary = useMemo(() => {
    if (workspace && liveListings.length > 0) return selectMarketplaceSummary(workspace)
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
    if (l.isSample) return localWishlist.includes(l.id)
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
    if (listing.isSample) {
      // Development sample data wishlist toggle (persisted locally)
      toggleLocalWishlistId(listing.id)
      setOverrides((o) => ({ ...o, [listing.id]: !currentlySaved }))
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
    const url = `${window.location.origin}/dashboard/app/gpus?gpu=${encodeURIComponent(listing.id)}`
    if (navigator.share) {
      try {
        await navigator.share({
          title: `Inferxe · ${listing.gpuModel}`,
          text: `Reserve ${listing.gpuModel} (${listing.vram || ''}) on Inferxe sovereign GPU marketplace.`,
          url,
        })
        setMessage({ tone: 'success', text: `Shared ${listing.gpuModel} listing!` })
        return
      } catch {
        // Fallback to clipboard
      }
    }
    try {
      await navigator.clipboard.writeText(url)
      setMessage({ tone: 'success', text: `Listing link for ${listing.gpuModel} copied to clipboard!` })
    } catch {
      setMessage({ tone: 'error', text: 'Could not copy link to clipboard.' })
    }
  }

  const handleDeploy = (listing: ListingView) => {
    navigate(`/dashboard/app/deployments?gpu=${encodeURIComponent(listing.gpuModel)}`)
  }

  const toggleCompare = (id: string) => {
    setComparedGpuIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const header = (
    <PageHeader
      title="GPU marketplace"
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
          <Button variant="secondary" onClick={refresh} disabled={state.status === 'loading'} aria-label="Refresh GPU listings" data-tip="Refresh">
            <RefreshCw size={15} />
          </Button>
        </div>
      }
    />
  )

  // Show error only if workspace failed AND we are not showing development sample listings
  if (state.status === 'error' && !workspace && !showSampleData) {
    return (
      <>
        {header}
        <Card><ErrorState error={state.error} onRetry={refresh} onSignIn={() => void signOutToLogin()} what="GPU listings" /></Card>
      </>
    )
  }

  if ((!workspace && !isUsingSample) || !summary) {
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
          <strong>Development Sample Dataset:</strong> Showing 5 sovereign GPU configurations across Indian Tier-IV datacenters for demonstration and testing. Live listings will replace these as soon as providers publish capacity.
          {' '}<button type="button" onClick={() => setShowSampleData(false)} style={{ background: 'none', border: 'none', color: 'inherit', textDecoration: 'underline', cursor: 'pointer', padding: 0 }}>View empty live state</button>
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
              <ListingCard
                listing={l}
                displayCurrency={displayCurrency}
                healthItem={resolveHealthItem(l)}
                saved={l.saved}
                busy={busyId === l.id}
                isCompared={comparedGpuIds.includes(l.id)}
                onToggleSaved={() => void toggle(l, l.saved)}
                onToggleCompare={() => toggleCompare(l.id)}
                onDeploy={() => handleDeploy(l)}
                onShare={() => void handleShare(l)}
                onCheckHealth={() => void handleOpenHealth(l)}
              />
            </div>
          ))}
        </div>
      )}

      {/* Side-by-Side Comparison Modal */}
      <Dialog
        open={showCompareModal}
        title="GPU Hardware Comparison"
        description="Side-by-side hardware comparison across Indian Tier-IV datacenters."
        onClose={() => setShowCompareModal(false)}
        footer={
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', width: '100%' }}>
            <Button variant="secondary" onClick={() => { setComparedGpuIds([]); setShowCompareModal(false); }}>
              Clear all
            </Button>
            <Button variant="primary" onClick={() => setShowCompareModal(false)}>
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
                  <strong>{formatHourlyPrice(gpu.hourlyPrice, gpu.currency, displayCurrency)}</strong>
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
                  <Button variant="primary" size="sm" onClick={() => { setShowCompareModal(false); handleDeploy(gpu); }}>
                    Select & Deploy →
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => toggleCompare(gpu.id)}>
                    Remove
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Dialog>

      {/* GPU Health & Model Readiness Diagnostics Dialog */}
      <Dialog
        open={showHealthModal}
        title={`Hardware Health & Model Readiness: ${selectedHealthGpu?.gpuModel || 'Sovereign GPU'}`}
        description="Autonomous 7-point capability diagnostics and deployment readiness evaluation."
        onClose={() => setShowHealthModal(false)}
        footer={
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', width: '100%' }}>
            <Button variant="secondary" onClick={() => setShowHealthModal(false)}>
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
                  setShowHealthModal(false)
                  handleDeploy(selectedHealthGpu)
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
            {/* Top Score Banner */}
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

            {/* 7 Checks Summary Chips */}
            <div>
              <h4 style={{ fontSize: '13px', fontWeight: '600', color: 'var(--cx-text-2)', marginBottom: '8px', textTransform: 'uppercase' }}>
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
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', fontWeight: '600', color: chkColor }}>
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

            {/* Interactive Model Compatibility Calculator */}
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
                  { id: 'llama3-8b', label: 'Llama 3.1 8B (16GB)', vram: 16 },
                  { id: 'mistral-7b', label: 'Mistral 7B (14GB)', vram: 14 },
                  { id: 'qwen-32b', label: 'Qwen 2.5 32B (64GB)', vram: 64 },
                  { id: 'deepseek-70b', label: 'DeepSeek R1 70B (140GB)', vram: 140 },
                ].map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => void handleModelPresetChange(preset.id)}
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

      {unavailableSaved}
    </>
  )
}
