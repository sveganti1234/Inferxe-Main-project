/**
 * Serverless GPU Profile Details Dialog — structured hardware and compatibility inspector
 * covering 6 sections using strictly verified backend profile & provider data:
 * 1. Profile Overview, 2. Hardware Specifications, 3. Memory & Compute,
 * 4. Provider Information, 5. Availability and Compatibility, 6. Endpoint Usage / Selection.
 */
import { useState } from 'react'
import { Check, Copy, Cpu, Layers, Plus, Server, ShieldCheck } from 'lucide-react'
import { humaniseCode } from '../data/selectors'
import {
  formatServerlessRate,
  providerSupportsCapability,
  type ServerlessCapabilitiesSummary,
  type ServerlessProfile,
} from '../data/serverless'
import { Dialog } from './Dialog'
import { Button, StatusPill } from './primitives'

export function extractProfileManufacturer(profile: ServerlessProfile): string {
  if (profile.manufacturer && profile.manufacturer.trim()) {
    return profile.manufacturer.trim()
  }
  const upper = profile.gpu_model.toUpperCase()
  if (upper.includes('NVIDIA')) return 'NVIDIA'
  if (upper.includes('AMD')) return 'AMD'
  if (upper.includes('INTEL')) return 'Intel'
  return 'Not reported'
}

export function ServerlessProfileDetailsDialog({
  open,
  profile,
  capabilities,
  onClose,
  onUseProfile,
}: {
  open: boolean
  profile: ServerlessProfile | null
  capabilities: ServerlessCapabilitiesSummary
  onClose: () => void
  onUseProfile?: (profile: ServerlessProfile) => void
}) {
  const [copied, setCopied] = useState(false)

  if (!profile) return null

  const manufacturer = extractProfileManufacturer(profile)
  const matchingProvider =
    capabilities.providers.find((p) => p.provider_id === profile.provider_id) ??
    capabilities.supported_providers.find((p) => p.provider_id === profile.provider_id)
  const canCreateEndpoint = Boolean(
    profile.available &&
      onUseProfile &&
      (providerSupportsCapability(matchingProvider, 'serverless_create_endpoint') ||
        profile.capabilities.includes('serverless_create_endpoint')),
  )
  const supportedCaps =
    profile.capabilities.length > 0 ? profile.capabilities : matchingProvider?.supported_operations ?? []

  const copyProfileId = async () => {
    try {
      await navigator.clipboard.writeText(profile.profile_id)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      // clipboard unavailable
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="wide"
      title={profile.gpu_model}
      description="Verified serverless GPU hardware profile, provider compatibility, and rate metadata."
      footer={
        <div className="cx-serverless-details-foot">
          <div className="cx-serverless-details-foot__actions">
            {canCreateEndpoint && onUseProfile ? (
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  onClose()
                  onUseProfile(profile)
                }}
              >
                <Plus size={14} aria-hidden="true" /> Use Profile
              </Button>
            ) : null}
          </div>
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
        </div>
      }
    >
      <div className="cx-deploy-details-content">
        {/* 1. Profile Overview */}
        <section className="cx-serverless-detail-box" aria-label="Profile Overview">
          <h3>Profile Overview</h3>
          <dl className="cx-deploy-details-dl">
            <div>
              <dt>GPU MODEL</dt>
              <dd>{profile.gpu_model}</dd>
            </div>
            <div>
              <dt>AVAILABILITY STATUS</dt>
              <dd>
                <StatusPill tone={profile.available ? 'success' : 'warning'} dot>
                  {profile.available ? 'Available' : 'Unavailable'}
                </StatusPill>
              </dd>
            </div>
            <div>
              <dt>PROFILE IDENTIFIER</dt>
              <dd className="cx-deploy-details-copy-row">
                <span className="cx-mono">{profile.profile_id}</span>
                <button
                  type="button"
                  className="cx-iconbtn-sm"
                  onClick={() => void copyProfileId()}
                  aria-label="Copy profile identifier"
                >
                  {copied ? <Check size={13} /> : <Copy size={13} />}
                </button>
              </dd>
            </div>
            <div>
              <dt>PRICING RATE</dt>
              <dd className="cx-mono">
                {formatServerlessRate(profile.price_per_second, profile.price_per_hour_equiv, profile.currency)}
              </dd>
            </div>
          </dl>
        </section>

        {/* 2. Hardware Specifications & 3. Memory & Compute */}
        <div className="cx-grid cx-grid--2">
          <section className="cx-serverless-detail-box" aria-label="Hardware Specifications">
            <div className="cx-serverless-form-section__head">
              <Cpu size={15} aria-hidden="true" />
              <h3>Hardware Specifications</h3>
            </div>
            <dl className="cx-kv">
              <dt>GPU model</dt>
              <dd>{profile.gpu_model}</dd>
              <dt>Manufacturer</dt>
              <dd>{manufacturer}</dd>
              <dt>Architecture</dt>
              <dd>{profile.architecture?.trim() || 'Not reported'}</dd>
            </dl>
          </section>

          <section className="cx-serverless-detail-box" aria-label="Memory & Compute">
            <div className="cx-serverless-form-section__head">
              <Layers size={15} aria-hidden="true" />
              <h3>Memory &amp; Compute</h3>
            </div>
            <dl className="cx-kv">
              <dt>GPU memory (VRAM)</dt>
              <dd className="cx-mono">{profile.vram_gb > 0 ? `${profile.vram_gb} GB` : 'Not reported'}</dd>
              <dt>Compute specifications</dt>
              <dd>{profile.compute_specs?.trim() || 'Not reported'}</dd>
              <dt>Per-second rate</dt>
              <dd className="cx-mono">
                {profile.price_per_second !== null
                  ? `${profile.currency} ${profile.price_per_second.toFixed(4)}/sec`
                  : 'Not reported'}
              </dd>
              <dt>Hourly equivalent</dt>
              <dd className="cx-mono">
                {profile.price_per_hour_equiv !== null
                  ? `${profile.currency} ${profile.price_per_hour_equiv.toFixed(2)}/hr`
                  : 'Not reported'}
              </dd>
            </dl>
          </section>
        </div>

        {/* 4. Provider Information & 5. Availability and Compatibility */}
        <div className="cx-grid cx-grid--2">
          <section className="cx-serverless-detail-box" aria-label="Provider Information">
            <div className="cx-serverless-form-section__head">
              <Server size={15} aria-hidden="true" />
              <h3>Provider Information</h3>
            </div>
            <dl className="cx-kv">
              <dt>Provider name</dt>
              <dd>{profile.provider_name}</dd>
              <dt>Provider ID</dt>
              <dd className="cx-mono">{profile.provider_id}</dd>
              <dt>Primary region</dt>
              <dd className="cx-mono">{profile.region || 'Not reported'}</dd>
              <dt>Verified regions</dt>
              <dd className="cx-mono">
                {matchingProvider && matchingProvider.regions.length > 0
                  ? matchingProvider.regions.join(', ')
                  : profile.region || 'Not reported'}
              </dd>
            </dl>
          </section>

          <section className="cx-serverless-detail-box" aria-label="Availability and Compatibility">
            <div className="cx-serverless-form-section__head">
              <ShieldCheck size={15} aria-hidden="true" />
              <h3>Availability &amp; Compatibility</h3>
            </div>
            <dl className="cx-kv">
              <dt>Profile readiness</dt>
              <dd>{profile.available ? 'Verified available for serverless endpoints' : 'Currently unavailable'}</dd>
              <dt>Provider status</dt>
              <dd>{matchingProvider ? humaniseCode(matchingProvider.status) : 'Not reported'}</dd>
              <dt>Provider notes</dt>
              <dd>{profile.availability_note || 'No additional provider notes reported'}</dd>
            </dl>
            {supportedCaps.length > 0 ? (
              <div className="cx-srv-prof-caps">
                {supportedCaps.map((cap) => (
                  <StatusPill key={cap} tone="neutral">
                    {humaniseCode(cap)}
                  </StatusPill>
                ))}
              </div>
            ) : null}
          </section>
        </div>

        {/* 6. Endpoint Usage / Selection */}
        <section className="cx-serverless-detail-box" aria-label="Endpoint Usage / Selection">
          <h3>Endpoint Usage &amp; Selection</h3>
          {canCreateEndpoint ? (
            <p className="cx-hint">
              This profile can be used directly in <strong>Create Endpoint</strong>, pre-filling{' '}
              <span className="cx-mono">{profile.provider_name}</span>, region{' '}
              <span className="cx-mono">{profile.region}</span>, and profile ID{' '}
              <span className="cx-mono">{profile.profile_id}</span>.
            </p>
          ) : (
            <p className="cx-hint">
              Endpoint creation is currently disabled for this profile because{' '}
              {!profile.available
                ? 'the provider marked this hardware profile unavailable.'
                : 'the connected provider does not advertise serverless endpoint creation.'}
            </p>
          )}
        </section>
      </div>
    </Dialog>
  )
}
