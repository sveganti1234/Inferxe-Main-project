/**
 * Serverless GPU — GPU Profiles Catalog Section
 *
 * Displays verified GPU profiles reported by enabled serverless providers,
 * with live search, manufacturer/VRAM/provider filters, sorting, a 6-section
 * hardware & compatibility details modal, and one-click endpoint pre-fill.
 */
import { useMemo, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpDown,
  Cpu,
  Eye,
  FilterX,
  HardDrive,
  Layers,
  Plus,
  Search,
  Server,
} from 'lucide-react'
import { formatInteger } from '../data/selectors'
import {
  formatServerlessRate,
  providerSupportsCapability,
  type ServerlessCapabilitiesSummary,
  type ServerlessProfile,
} from '../data/serverless'
import type { ResourceState } from '../data/useAsyncResource'
import { getSection, sectionHref } from '../navigation'
import { Select, TextInput } from './controls'
import { Button, ButtonLink, Card, CardHeader, Notice, StatusPill } from './primitives'
import { extractProfileManufacturer } from './ServerlessProfileDetailsDialog'
import { EmptyState, ErrorState, LoadingBlock, Skeleton } from './states'

export type ProfileSortOrder = 'vram-desc' | 'vram-asc' | 'name-asc' | 'name-desc'

export function ServerlessProfilesSection({
  capabilitiesState,
  capabilities,
  backendIntegrated,
  canCreateEndpoint,
  onRetryCapabilities,
  onViewDetails,
  onUseProfile,
  onCreateEndpoint,
}: {
  capabilitiesState: ResourceState<ServerlessCapabilitiesSummary>
  capabilities: ServerlessCapabilitiesSummary
  backendIntegrated: boolean
  canCreateEndpoint: boolean
  onRetryCapabilities: () => void
  onViewDetails: (profile: ServerlessProfile) => void
  onUseProfile: (profile: ServerlessProfile) => void
  onCreateEndpoint: () => void
}) {
  const [query, setQuery] = useState('')
  const [manufacturerFilter, setManufacturerFilter] = useState<string>('all')
  const [vramFilter, setVramFilter] = useState<string>('all')
  const [providerFilter, setProviderFilter] = useState<string>('all')
  const [sortOrder, setSortOrder] = useState<ProfileSortOrder>('vram-desc')

  const initialLoading = capabilitiesState.status === 'loading' && !capabilitiesState.data
  const profiles = capabilities.profiles

  // Summary metrics derived strictly from reported backend data
  const availableCount = useMemo(
    () => profiles.filter((p) => p.available).length,
    [profiles],
  )

  const distinctGpuModelsCount = useMemo(() => {
    const models = new Set(
      profiles
        .map((p) => p.gpu_model.trim())
        .filter(Boolean),
    )
    return models.size
  }, [profiles])

  const providerOptions = useMemo(() => {
    const byId = new Map<string, string>()
    for (const p of profiles) {
      if (p.provider_id && !byId.has(p.provider_id)) {
        byId.set(p.provider_id, p.provider_name || p.provider_id)
      }
    }
    return [...byId.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [profiles])

  const supportedProvidersCount = useMemo(() => {
    const providerIds = new Set<string>(capabilities.supported_providers.map((p) => p.provider_id))
    for (const p of profiles) {
      if (p.provider_id) providerIds.add(p.provider_id)
    }
    return providerIds.size
  }, [capabilities.supported_providers, profiles])

  const manufacturerOptions = useMemo(() => {
    const seen = new Set<string>()
    for (const p of profiles) {
      const m = extractProfileManufacturer(p)
      if (m !== 'Not reported') seen.add(m)
    }
    return [...seen].sort((a, b) => a.localeCompare(b))
  }, [profiles])

  const vramOptions = useMemo(() => {
    const sizes = new Set<number>()
    for (const p of profiles) {
      if (typeof p.vram_gb === 'number' && Number.isFinite(p.vram_gb) && p.vram_gb > 0) {
        sizes.add(p.vram_gb)
      }
    }
    return [...sizes].sort((a, b) => a - b)
  }, [profiles])

  const hasActiveFilters =
    query.trim().length > 0 ||
    manufacturerFilter !== 'all' ||
    vramFilter !== 'all' ||
    providerFilter !== 'all'

  const clearFilters = () => {
    setQuery('')
    setManufacturerFilter('all')
    setVramFilter('all')
    setProviderFilter('all')
  }

  const filteredProfiles = useMemo(() => {
    const q = query.trim().toLowerCase()
    const matches = profiles.filter((p) => {
      const manufacturer = extractProfileManufacturer(p)
      if (manufacturerFilter !== 'all' && manufacturer !== manufacturerFilter) return false
      if (vramFilter !== 'all' && String(p.vram_gb) !== vramFilter) return false
      if (providerFilter !== 'all' && p.provider_id !== providerFilter) return false
      if (!q) return true
      return [
        p.gpu_model,
        p.profile_id,
        p.provider_name,
        p.provider_id,
        p.region,
        manufacturer,
        p.architecture ?? '',
        p.compute_specs ?? '',
      ]
        .join(' ')
        .toLowerCase()
        .includes(q)
    })

    return [...matches].sort((a, b) => {
      if (sortOrder === 'vram-asc') {
        const diff = (a.vram_gb || 0) - (b.vram_gb || 0)
        return diff !== 0 ? diff : a.gpu_model.localeCompare(b.gpu_model)
      }
      if (sortOrder === 'name-asc') {
        return a.gpu_model.localeCompare(b.gpu_model) || a.profile_id.localeCompare(b.profile_id)
      }
      if (sortOrder === 'name-desc') {
        return b.gpu_model.localeCompare(a.gpu_model) || b.profile_id.localeCompare(a.profile_id)
      }
      const diff = (b.vram_gb || 0) - (a.vram_gb || 0)
      return diff !== 0 ? diff : a.gpu_model.localeCompare(b.gpu_model)
    })
  }, [profiles, query, manufacturerFilter, vramFilter, providerFilter, sortOrder])

  return (
    <div className="cx-srv-prof-wrap">
      {/* ── Four Real Summary Cards ── */}
      <div className="cx-grid cx-grid--4" role="list" aria-label="GPU profiles summary">
        <Card as="div" className="cx-srv-ov-stat">
          <div role="listitem">
            <div className="cx-stat-card__head">
              <span className="cx-stat-card__label">Total GPU Profiles</span>
              <span className="cx-stat-icon-wrap" aria-hidden="true">
                <Layers size={16} />
              </span>
            </div>
            {initialLoading ? (
              <Skeleton width="50%" height={28} />
            ) : (
              <div className="cx-stat-card__val">{formatInteger(profiles.length)}</div>
            )}
            <div className="cx-stat-card__hint">
              {profiles.length === 0
                ? 'No verified profiles reported'
                : 'Verified serverless hardware configurations'}
            </div>
          </div>
        </Card>

        <Card as="div" className="cx-srv-ov-stat">
          <div role="listitem">
            <div className="cx-stat-card__head">
              <span className="cx-stat-card__label">Available Profiles</span>
              <span className="cx-stat-icon-wrap" aria-hidden="true">
                <Cpu size={16} />
              </span>
            </div>
            {initialLoading ? (
              <Skeleton width="50%" height={28} />
            ) : (
              <div className={`cx-stat-card__val${availableCount > 0 ? ' cx-stat-card__val--green' : ''}`}>
                {formatInteger(availableCount)}
              </div>
            )}
            <div className="cx-stat-card__hint">
              {!backendIntegrated && profiles.length === 0
                ? 'Pending provider verification'
                : availableCount > 0
                  ? 'Ready for endpoint creation'
                  : 'None currently available'}
            </div>
          </div>
        </Card>

        <Card as="div" className="cx-srv-ov-stat">
          <div role="listitem">
            <div className="cx-stat-card__head">
              <span className="cx-stat-card__label">GPU Models</span>
              <span className="cx-stat-icon-wrap" aria-hidden="true">
                <HardDrive size={16} />
              </span>
            </div>
            {initialLoading ? (
              <Skeleton width="50%" height={28} />
            ) : (
              <div className="cx-stat-card__val">{formatInteger(distinctGpuModelsCount)}</div>
            )}
            <div className="cx-stat-card__hint">
              {distinctGpuModelsCount === 1
                ? '1 distinct GPU model'
                : `${formatInteger(distinctGpuModelsCount)} distinct GPU models`}
            </div>
          </div>
        </Card>

        <Card as="div" className="cx-srv-ov-stat">
          <div role="listitem">
            <div className="cx-stat-card__head">
              <span className="cx-stat-card__label">Supported Providers</span>
              <span className="cx-stat-icon-wrap" aria-hidden="true">
                <Server size={16} />
              </span>
            </div>
            {initialLoading ? (
              <Skeleton width="50%" height={28} />
            ) : (
              <div className="cx-stat-card__val">{formatInteger(supportedProvidersCount)}</div>
            )}
            <div className="cx-stat-card__hint">
              {supportedProvidersCount === 0
                ? 'None active'
                : providerOptions.length > 0
                  ? providerOptions.map((p) => p.name).join(', ')
                  : 'Provider adapters active'}
            </div>
          </div>
        </Card>
      </div>

      {/* ── Capability / Provider Refresh Notice ── */}
      {capabilitiesState.status === 'error' && capabilitiesState.data ? (
        <Notice icon={<AlertTriangle size={16} />} tone="warning">
          Unable to refresh the GPU profile catalog right now. Showing last verified hardware profiles.
        </Notice>
      ) : null}

      {/* ── Profiles Catalog Card ── */}
      <section aria-labelledby="cx-serverless-profiles-title">
        <Card>
          <CardHeader
            id="cx-serverless-profiles-title"
            title="GPU Profiles"
            description="Verified GPU profiles reported by serverless-capable providers (Dedicated GPU inventory is kept strictly separate)."
            action={
              profiles.length > 0 ? (
                <StatusPill tone={filteredProfiles.length > 0 ? 'success' : 'neutral'}>
                  {formatInteger(filteredProfiles.length)} of {formatInteger(profiles.length)} verified
                </StatusPill>
              ) : (
                <StatusPill tone="neutral">0 verified</StatusPill>
              )
            }
          />

          {initialLoading ? (
            <LoadingBlock lines={5} label="Loading serverless GPU profiles" />
          ) : capabilitiesState.status === 'error' && !capabilitiesState.data ? (
            <ErrorState
              error={capabilitiesState.error}
              onRetry={onRetryCapabilities}
              what="serverless GPU profiles"
            />
          ) : profiles.length === 0 ? (
            <div className="cx-srv-prof-empty">
              <EmptyState
                icon={<Cpu size={26} />}
                title="No verified serverless GPU profiles available"
                body={
                  <>
                    <span>
                      Dedicated GPU offerings are not reused without provider verification.
                    </span>
                    {!canCreateEndpoint ? (
                      <span className="cx-hint cx-srv-prof-empty__note">
                        {' '}
                        Endpoint creation is unavailable until a serverless GPU provider is integrated.
                      </span>
                    ) : null}
                  </>
                }
                actions={
                  <>
                    <Button variant="secondary" size="sm" onClick={onRetryCapabilities}>
                      Retry
                    </Button>
                    {canCreateEndpoint ? (
                      <Button variant="primary" size="sm" onClick={onCreateEndpoint}>
                        <Plus size={14} aria-hidden="true" /> Create Endpoint
                      </Button>
                    ) : null}
                    <ButtonLink to={sectionHref(getSection('gpus'))} variant="primary" size="sm">
                      Browse Dedicated GPU
                    </ButtonLink>
                  </>
                }
              />
            </div>
          ) : (
            <>
              {/* ── Responsive Search, Filters & Sort Toolbar ── */}
              <div className="cx-srv-ep-toolbar" role="search" aria-label="Filter GPU profiles">
                <div className="cx-searchbox cx-srv-ep-toolbar__search">
                  <Search size={16} aria-hidden="true" />
                  <TextInput
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search GPU model, profile ID, or region…"
                    aria-label="Search GPU profiles by model or ID"
                  />
                </div>

                <Select
                  value={manufacturerFilter}
                  onChange={(e) => setManufacturerFilter(e.target.value)}
                  aria-label="Filter profiles by manufacturer"
                  className="cx-filterbar__select"
                >
                  <option value="all">All manufacturers</option>
                  {manufacturerOptions.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </Select>

                <Select
                  value={vramFilter}
                  onChange={(e) => setVramFilter(e.target.value)}
                  aria-label="Filter profiles by VRAM"
                  className="cx-filterbar__select"
                >
                  <option value="all">All VRAM</option>
                  {vramOptions.map((size) => (
                    <option key={size} value={String(size)}>
                      {size} GB VRAM
                    </option>
                  ))}
                </Select>

                <Select
                  value={providerFilter}
                  onChange={(e) => setProviderFilter(e.target.value)}
                  aria-label="Filter profiles by provider"
                  className="cx-filterbar__select"
                >
                  <option value="all">All providers</option>
                  {providerOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.name}
                    </option>
                  ))}
                </Select>

                <div className="cx-srv-ep-toolbar__sort">
                  <ArrowUpDown size={14} aria-hidden="true" className="cx-muted" />
                  <Select
                    value={sortOrder}
                    onChange={(e) => setSortOrder(e.target.value as ProfileSortOrder)}
                    aria-label="Sort GPU profiles"
                    className="cx-filterbar__select"
                  >
                    <option value="vram-desc">VRAM: High to Low</option>
                    <option value="vram-asc">VRAM: Low to High</option>
                    <option value="name-asc">Name: A to Z</option>
                    <option value="name-desc">Name: Z to A</option>
                  </Select>
                </div>

                {hasActiveFilters ? (
                  <Button variant="ghost" size="sm" onClick={clearFilters}>
                    <FilterX size={14} aria-hidden="true" /> Clear Filters
                  </Button>
                ) : null}
              </div>

              {filteredProfiles.length === 0 ? (
                <EmptyState
                  compact
                  icon={<FilterX size={24} />}
                  title="No matching GPU profiles found"
                  body="No verified GPU profiles match the active search or filter criteria. Clear filters to view the full catalog."
                  actions={
                    <Button variant="secondary" size="sm" onClick={clearFilters}>
                      Clear Filters
                    </Button>
                  }
                />
              ) : (
                <div className="cx-grid cx-grid--3 cx-serverless-profiles">
                  {filteredProfiles.map((profile) => {
                    const manufacturer = extractProfileManufacturer(profile)
                    const vramLabel =
                      typeof profile.vram_gb === 'number' && profile.vram_gb > 0
                        ? `${profile.vram_gb} GB VRAM`
                        : 'VRAM not reported'
                    const architectureLabel = profile.architecture?.trim() || 'Not reported'
                    const computeLabel = profile.compute_specs?.trim()
                    const rateLabel = formatServerlessRate(
                      profile.price_per_second,
                      profile.price_per_hour_equiv,
                      profile.currency,
                    )
                    const matchingProvider =
                      capabilities.providers.find((p) => p.provider_id === profile.provider_id) ??
                      capabilities.supported_providers.find((p) => p.provider_id === profile.provider_id)
                    const supportsCreate =
                      providerSupportsCapability(matchingProvider, 'serverless_create_endpoint') ||
                      profile.capabilities.includes('serverless_create_endpoint')
                    const canUseProfile = Boolean(profile.available && supportsCreate)
                    const useDisabledReason = !profile.available
                      ? profile.availability_note || 'Profile is currently unavailable for deployment'
                      : !supportsCreate
                        ? 'Provider does not support serverless endpoint creation'
                        : undefined

                    return (
                      <article key={`${profile.provider_id}:${profile.profile_id}`} className="cx-serverless-profile">
                        <div className="cx-serverless-profile__head">
                          <div>
                            <h3 className="cx-serverless-profile__title">{profile.gpu_model}</h3>
                            <p className="cx-serverless-profile__sub">
                              {manufacturer} · {vramLabel}
                            </p>
                          </div>
                          <StatusPill tone={profile.available ? 'success' : 'neutral'} dot>
                            {profile.available ? 'Available' : 'Unavailable'}
                          </StatusPill>
                        </div>

                        <dl className="cx-kv cx-listing__specs cx-srv-prof-specs">
                          <div className="cx-listing__spec">
                            <dt>Architecture</dt>
                            <dd>{architectureLabel}</dd>
                          </div>
                          {computeLabel ? (
                            <div className="cx-listing__spec">
                              <dt>Compute</dt>
                              <dd>{computeLabel}</dd>
                            </div>
                          ) : null}
                          <div className="cx-listing__spec">
                            <dt>Provider</dt>
                            <dd>
                              {profile.provider_name} · <span className="cx-mono">{profile.region}</span>
                            </dd>
                          </div>
                          <div className="cx-listing__spec">
                            <dt>Rate</dt>
                            <dd className="cx-mono">{rateLabel}</dd>
                          </div>
                          <div className="cx-listing__spec">
                            <dt>Profile ID</dt>
                            <dd className="cx-mono">{profile.profile_id}</dd>
                          </div>
                        </dl>

                        {profile.availability_note ? (
                          <p className="cx-serverless-profile__role">{profile.availability_note}</p>
                        ) : null}

                        <div className="cx-serverless-profile__foot cx-srv-prof-actions">
                          <Button
                            variant="primary"
                            size="sm"
                            onClick={() => onViewDetails(profile)}
                            aria-label={`View details for ${profile.gpu_model} (${profile.profile_id})`}
                          >
                            <Eye size={13} aria-hidden="true" /> View Details
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={!canUseProfile}
                            onClick={() => onUseProfile(profile)}
                            aria-label={`Use profile ${profile.gpu_model} (${profile.profile_id})`}
                            title={useDisabledReason}
                          >
                            <Plus size={13} aria-hidden="true" /> Use Profile
                          </Button>
                        </div>
                      </article>
                    )
                  })}
                </div>
              )}
            </>
          )}
        </Card>
      </section>
    </div>
  )
}
